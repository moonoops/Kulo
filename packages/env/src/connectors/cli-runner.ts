import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ConnectorCallResult } from "@kulo/protocol";
import { isExecutableFile } from "../platform-fs.js";
import { preserveWindowsCoreEnv, resolveWindowsNpmCmdTarget } from "../platform-process.js";
import { augmentedNativePath } from "../trusted-execution.js";

export type CliResult = { ok: boolean; stdout: string; stderr: string; code?: string; exitCode?: number };
export type CliRunner = (args: string[], timeout: number, input?: string) => Promise<CliResult>;
export const failed = (code: string, error: string): ConnectorCallResult => ({ ok: false, code, error });
export const changed = () => failed("account_changed", "登录账号已变更，请重新连接。");
export const fingerprint = (fields: readonly string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export const object = (v: unknown): Record<string, unknown> => typeof v === "object" && v && !Array.isArray(v) ? v as Record<string, unknown> : {};
export const text = (v: unknown, max = 256) => typeof v === "string" && v.length <= max && !/[\x00-\x1f\x7f]/.test(v) ? v.trim() : "";

/** Resolve installed executables once per operation. Never run a shell or inherit CLI token overrides. */
export function resolveCli(name: "gh" | "lark-cli", signal?: AbortSignal): CliRunner | undefined {
  const PATH = augmentedNativePath();
  const env = preserveWindowsCoreEnv({
    HOME: os.homedir(), PATH, LANG: "en_US.UTF-8", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1",
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
  });
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "TMPDIR"]) {
    for (const k of [key, key.toLowerCase()]) if (process.env[k]) env[k] = process.env[k];
  }
  for (const dir of PATH.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, name + (process.platform === "win32" ? ".exe" : ""));
    const installed = isExecutableFile(exe);
    const shim = !installed && process.platform === "win32" ? resolveWindowsNpmCmdTarget(path.join(dir, name + ".cmd")) : undefined;
    if (!installed && !shim) continue;
    return (args, timeout, input) => new Promise((resolve) => {
      let stdinFailed = false;
      const child = execFile(shim ? process.execPath : exe, shim ? [shim.scriptPath, ...args] : args, {
        cwd: os.tmpdir(), env, timeout, signal, encoding: "utf8", maxBuffer: 512 * 1024, windowsHide: true, killSignal: "SIGKILL",
      }, (error, stdout, stderr) => resolve({
        ok: !error && !stdinFailed, stdout, stderr,
        ...(typeof error?.code === "number" ? { exitCode: error.code } : error ? { code: error.killed ? "timeout" : error.code } : {}),
      }));
      child.stdin?.on("error", () => { stdinFailed = true; }).end(input);
    });
  }
  return undefined;
}
