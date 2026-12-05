import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { removeReadonlyTreeSync, safeChmodSync } from "./platform-fs.js";

declare const KULO_WINDOWS_SANDBOX_SOURCE: string | undefined;

export interface WindowsSandboxOptions {
  workspaceDir: string; workspaceRoot?: string; managedScratchRoot?: string; scratchDir?: string;
  temporaryDir: string; executable: string; readOnly?: boolean; runtimePaths?: readonly string[];
  protectedPaths: readonly string[]; writeDeniedPaths?: readonly string[]; port: number;
  networkBackend?: "wfp" | "basic";
  network?: { localConnectPorts?: readonly number[]; localListenPorts?: readonly number[]; offline?: boolean };
}

export interface WindowsSandboxPolicy extends Omit<WindowsSandboxOptions, "readOnly" | "runtimePaths" | "protectedPaths" | "writeDeniedPaths" | "networkBackend" | "network"> {
  version: 1;
  readOnly: boolean;
  runtimePaths?: string[];
  protectedPaths: string[];
  writeDeniedPaths?: string[];
  network: { backend: "wfp" | "basic"; localConnectPorts: number[]; localListenPorts: number[]; offline?: boolean };
}

const controlDirectories = new Map<string, string>();
const LOCAL_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const UNC_PATH_RE = /^\\\\[^\\/?]+\\[^\\/?]+/;
const PS_FLAGS = ["-NoLogo", "-NoProfile", "-NonInteractive"] as const;

function localWindowsPath(value: string): string {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value) || !LOCAL_DRIVE_RE.test(value)) {
    throw new Error("Windows sandbox requires an absolute local drive path");
  }
  if (value.slice(2).includes(":")) throw new Error("Windows sandbox cannot authorize an alternate data stream");
  const normalized = path.win32.normalize(value);
  if (normalized === path.win32.parse(normalized).root) throw new Error("Windows sandbox cannot authorize a drive root");
  return normalized;
}

function windowsProtectedPaths(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => LOCAL_DRIVE_RE.test(v) || UNC_PATH_RE.test(v)).map((v) => {
    if (/[\x00-\x1f\x7f]/.test(v) || /^\\\\[?.]\\/.test(v)) throw new Error("Invalid Windows private resource path");
    return path.win32.normalize(v);
  }))];
}

function normalizePorts(values: readonly number[]): number[] {
  if (values.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) {
    throw new Error("Worker network capabilities require explicit TCP ports from 1 to 65535");
  }
  return [...new Set(values)].sort((a, b) => a - b);
}

export function buildWindowsSandboxPolicy(options: WindowsSandboxOptions): WindowsSandboxPolicy {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("Invalid Worker development port");
  const backend = options.networkBackend ?? "wfp";
  const connectPorts = normalizePorts(options.network?.localConnectPorts ?? []);
  if (backend === "basic" && (options.network?.offline || connectPorts.length > 0)) {
    throw new Error("Strict network policy requires Windows WFP sandbox backend");
  }
  return {
    version: 1,
    workspaceDir: localWindowsPath(options.workspaceDir),
    ...(options.workspaceRoot ? { workspaceRoot: localWindowsPath(options.workspaceRoot) } : {}),
    ...(options.managedScratchRoot ? { managedScratchRoot: localWindowsPath(options.managedScratchRoot) } : {}),
    ...(options.scratchDir ? { scratchDir: localWindowsPath(options.scratchDir) } : {}),
    temporaryDir: localWindowsPath(options.temporaryDir),
    executable: localWindowsPath(options.executable),
    readOnly: Boolean(options.readOnly),
    ...(options.runtimePaths?.length ? { runtimePaths: options.runtimePaths.map(localWindowsPath) } : {}),
    protectedPaths: windowsProtectedPaths(options.protectedPaths),
    ...(options.writeDeniedPaths?.length ? { writeDeniedPaths: windowsProtectedPaths(options.writeDeniedPaths) } : {}),
    port: options.port,
    network: {
      backend,
      localConnectPorts: backend === "basic" ? [] : connectPorts,
      localListenPorts: backend === "basic" ? [] : normalizePorts([options.port, ...(options.network?.localListenPorts ?? [])]),
      ...(backend === "wfp" && options.network?.offline ? { offline: true } : {}),
    },
  };
}

const nativePowerShell = (): string =>
  path.win32.join(process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows") : "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function privateControlDirectory(): string {
  if (process.platform !== "win32") return fs.mkdtempSync(path.join(os.tmpdir(), "kulo-windows-control-"));
  const directory = localWindowsPath(path.join(os.tmpdir(), `kulo-windows-control-${randomUUID()}`));
  const encodedPath = Buffer.from(directory, "utf8").toString("base64");
  // Create with a protected DACL atomically before writing code.
  const source = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class KuloPrivateControlDirectory {
  [StructLayout(LayoutKind.Sequential)] public struct Attributes { public int Length; public IntPtr Descriptor; public int Inherit; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CreateDirectory(string path, ref Attributes attributes);
}
'@
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sec=New-Object Security.AccessControl.DirectorySecurity
$sec.SetSecurityDescriptorSddlForm('O:'+$sid+'D:P(A;OICI;FA;;;'+$sid+')(A;OICI;FA;;;SY)')
$bytes=$sec.GetSecurityDescriptorBinaryForm()
$mem=[Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
try {
  [Runtime.InteropServices.Marshal]::Copy($bytes,0,$mem,$bytes.Length)
  $attr=New-Object KuloPrivateControlDirectory+Attributes
  $attr.Length=[Runtime.InteropServices.Marshal]::SizeOf($attr); $attr.Descriptor=$mem
  $dir=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))
  if(-not [KuloPrivateControlDirectory]::CreateDirectory($dir,[ref]$attr)) { throw (New-Object ComponentModel.Win32Exception([Runtime.InteropServices.Marshal]::GetLastWin32Error())) }
} finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($mem) }`;
  const result = spawnSync(nativePowerShell(), [...PS_FLAGS, "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")], {
    encoding: "utf8", timeout: 30_000, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error("Cannot create a protected Windows sandbox launcher directory");
  return directory;
}

function launcherCommand(policyArgument: string): readonly string[] {
  const source = typeof KULO_WINDOWS_SANDBOX_SOURCE === "string"
    ? KULO_WINDOWS_SANDBOX_SOURCE
    : fs.readFileSync(fileURLToPath(new URL("../native/windows-sandbox.ps1", import.meta.url)), "utf8");
  const directory = privateControlDirectory();
  const script = path.join(directory, "windows-sandbox.ps1");
  try {
    safeChmodSync(directory, 0o700);
    fs.writeFileSync(script, source, { flag: "wx", mode: 0o600 });
    controlDirectories.set(script, directory);
    return [nativePowerShell(), ...PS_FLAGS, "-File", script, policyArgument];
  } catch (error) {
    removeReadonlyTreeSync(directory);
    throw error;
  }
}

export function createWindowsSandboxCommand(options: WindowsSandboxOptions): readonly string[] {
  const policy = Buffer.from(JSON.stringify(buildWindowsSandboxPolicy(options)), "utf8").toString("base64");
  if (policy.length > 24_000) throw new Error("Windows sandbox policy exceeds the process command line limit");
  return launcherCommand(policy);
}

export const createWindowsSandboxSetupCommand = (): readonly string[] => launcherCommand("--setup");
export const createWindowsBasicSandboxSetupCommand = (): readonly string[] => launcherCommand("--setup-basic");

/** Call only after the trusted launcher has exited, including failed startup. */
export function cleanupWindowsSandboxCommand(command: readonly string[]): void {
  const fileIndex = command.indexOf("-File");
  const script = fileIndex >= 0 ? command[fileIndex + 1] : undefined;
  const directory = script ? controlDirectories.get(script) : undefined;
  if (!script || !directory) return;
  if (process.platform === "win32") {
    const res = spawnSync(command[0]!, [...command.slice(1, fileIndex + 2), "--cleanup"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
    if (res.error || res.status !== 0) throw new Error("Windows sandbox permissions cleanup is pending; retained the native cleanup helper for retry");
  }
  removeReadonlyTreeSync(directory);
  controlDirectories.delete(script);
}
