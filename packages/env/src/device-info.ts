import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeviceSystemInfo } from "@kulo/protocol";
import { collectDeviceIps } from "./device-network.js";

const GENERIC_DMI = new Set(["system product name", "to be filled by o.e.m.", "default string", "not specified", "none", "unknown", "not applicable"]);
let cachedStatic: Omit<DeviceSystemInfo, "hostname" | "ips"> | undefined;

function field(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const s = value.trim().replace(/[ \t]+/g, " ");
  return s && s.length <= 256 && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029\uFFFD]/u.test(s) ? s : undefined;
}
function sanitizeModel(value: unknown) {
  const model = field(value);
  return model && !GENERIC_DMI.has(model.toLowerCase()) ? model : undefined;
}

function runQuery(cmd: string, args: readonly string[], timeout: number) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch (err) {
    const { code, status, signal } = err as NodeJS.ErrnoException & { status?: number; signal?: string };
    if (typeof status === "number" || signal || ["ENOENT", "EACCES", "EPERM", "ENOBUFS", "ETIMEDOUT"].includes(code ?? "")) return;
    throw err;
  }
}

// sysfs properties can have a reported size of zero. Bound the actual read instead.
function readProperty(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return;
    const buffer = Buffer.alloc(16 * 1024);
    const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (n < buffer.length) return buffer.toString("utf8", 0, n);
  } catch (err) {
    if (!["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ENODEV", "EIO"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export const parseMacHardwareModelOutput = (src: { ioregProduct?: string; systemProfiler?: string; sysctlHwModel?: string }): string | undefined =>
  sanitizeModel(src.ioregProduct?.match(/"product-name"[ \t]*=[ \t]*<"([^"\r\n]+)">/i)?.[1]) ??
  sanitizeModel(src.systemProfiler?.match(/^[ \t]*Model Name:[ \t]*(.+)$/im)?.[1]) ?? sanitizeModel(src.sysctlHwModel);

// Only Apple hardware product names / model identifiers, never hostnames or user aliases.
function appleChassis(model: string) {
  if (/^MacBook(?: ?(?:Air|Pro))?(?:\d+,\d+|\b)/i.test(model)) return "laptop";
  if (/^Mac ?mini(?:\d+,\d+|\b)/i.test(model)) return "mini";
  if (/^(?:iMac(?: ?Pro)?|Mac ?(?:Studio|Pro))(?:\d+,\d+|\b)/i.test(model)) return "desktop";
}

// SMBIOS type 3 chassis codes, shared by Linux DMI and Win32_SystemEnclosure.
function chassisType(kind: unknown) {
  switch (kind) {
    case 3: case 4: case 5: case 6: case 7: case 13: case 15: case 24: return "desktop";
    case 8: case 9: case 10: case 14: case 31: case 32: return "laptop";
    case 17: case 23: case 28: return "server";
    case 35: return "mini";
  }
}

function linuxVersion(raw: string) {
  const fields = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const pair = /^(PRETTY_NAME|NAME|VERSION_ID|VERSION)=(.*)$/.exec(line);
    if (!pair) continue;
    const v = pair[2]!.trim();
    if (/^["']/.test(v) && (v.length < 2 || v.at(-1) !== v[0])) continue;
    const value = field(/^["']/.test(v) ? v.slice(1, -1).replace(/\\(["\\$`])/g, "$1") : v);
    if (value) fields.set(pair[1]!, value);
  }
  return fields.get("PRETTY_NAME") ?? (fields.has("NAME")
    ? field([fields.get("NAME"), fields.get("VERSION") ?? fields.get("VERSION_ID")].filter(Boolean).join(" ")) : undefined);
}

// One bounded, read-only query. Never serialize the full CIM objects or their identifiers.
const WINDOWS_IDENTITY = [
  "$ErrorActionPreference='SilentlyContinue'", "[Console]::OutputEncoding=[Text.UTF8Encoding]::new()",
  "$caption=(Get-CimInstance Win32_OperatingSystem -Property Caption).Caption",
  "$version=Get-ItemPropertyValue -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' -Name DisplayVersion",
  "$model=(Get-CimInstance Win32_ComputerSystem -Property Model).Model",
  "$chassis=@((Get-CimInstance Win32_SystemEnclosure -Property ChassisTypes).ChassisTypes)",
  "@{caption=$caption; displayVersion=$version; model=$model; chassis=$chassis} | ConvertTo-Json -Compress",
].join(";");

function windowsIdentity(raw: string) {
  let data: Record<string, unknown>;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch (err) { if (err instanceof SyntaxError) return {}; throw err; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const caption = field(data.caption)?.replace(/^Microsoft /i, ""), version = field(data.displayVersion);
  const osVersion = caption && field([caption, version].filter(Boolean).join(" "));
  const model = sanitizeModel(data.model);
  const formFactor = Array.isArray(data.chassis) ? data.chassis.map(chassisType).find(Boolean) : undefined;
  return { model, osVersion, formFactor } as const;
}

export function collectDesktopIdentity(platform: NodeJS.Platform, run = runQuery, read = readProperty) {
  if (platform === "darwin") {
    const model = parseMacHardwareModelOutput({ ioregProduct: run("/usr/sbin/ioreg", ["-r", "-d", "2", "-n", "product"], 1000) }) ??
      parseMacHardwareModelOutput({ systemProfiler: run("/usr/sbin/system_profiler", ["SPHardwareDataType"], 2000) }) ??
      parseMacHardwareModelOutput({ sysctlHwModel: run("/usr/sbin/sysctl", ["-n", "hw.model"], 1000) });
    const version = field(run("/usr/bin/sw_vers", ["-productVersion"], 1000));
    return { model, formFactor: model ? appleChassis(model) : undefined,
      osVersion: version && /^\d+(?:\.\d+){1,3}$/.test(version) ? field("macOS " + version) : undefined } as const;
  }
  if (platform === "linux") {
    const dmi = "/sys/devices/virtual/dmi/id/";
    const model = sanitizeModel(read(dmi + "product_name")) ?? sanitizeModel(read("/sys/firmware/devicetree/base/model")?.replace(/\0+$/, ""));
    const osVersion = linuxVersion(read("/etc/os-release") ?? read("/usr/lib/os-release") ?? "");
    const type = read(dmi + "chassis_type")?.trim();
    return { model, osVersion, formFactor: type && /^\d+$/.test(type) ? chassisType(Number(type)) : undefined } as const;
  }
  if (platform === "win32") {
    const exe = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return windowsIdentity(run(exe, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_IDENTITY], 2500) ?? "");
  }
  return {};
}

export function collectDeviceSystemInfo(): DeviceSystemInfo {
  if (!cachedStatic) {
    const platform = os.platform();
    cachedStatic = { platform, arch: os.arch(), release: os.release(), cpu: os.cpus()[0]?.model ?? "", memoryBytes: os.totalmem(), ...collectDesktopIdentity(platform) };
  }
  return { hostname: os.hostname(), ...cachedStatic, ips: collectDeviceIps() };
}
