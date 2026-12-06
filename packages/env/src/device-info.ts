import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import type { DeviceSystemInfo } from "@kulo/protocol";
import { collectDeviceIps } from "./device-network.js";

const GENERIC_DMI = new Set(["system product name", "to be filled by o.e.m.", "default string", "not specified", "none", "unknown"]);
let cachedModel: string | null | undefined, cachedStatic: Omit<DeviceSystemInfo, "hostname" | "ips"> | undefined;

function sanitizeModel(raw: string | undefined): string | undefined {
  const s = raw?.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return !s || s.length > 256 || GENERIC_DMI.has(s.toLowerCase()) ? undefined : s;
}
const runQuery = (cmd: string, args: readonly string[], timeout: number) => {
  try { return execFileSync(cmd, args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "ignore"] }); } catch { return undefined; }
};

export const parseMacHardwareModelOutput = (src: { ioregProduct?: string; systemProfiler?: string; sysctlHwModel?: string }): string | undefined =>
  sanitizeModel(src.ioregProduct?.match(/"product-name"\s*=\s*<"([^"]+)">/i)?.[1]) ??
  sanitizeModel(src.systemProfiler?.match(/^\s*Model Name:\s*(.+)$/im)?.[1]) ?? sanitizeModel(src.sysctlHwModel);

function detectHardwareModel(): string | undefined {
  if (cachedModel !== undefined) return cachedModel ?? undefined;
  let detected: string | undefined;
  if (process.platform === "darwin") {
    detected = parseMacHardwareModelOutput({ ioregProduct: runQuery("ioreg", ["-r", "-d", "2", "-n", "product"], 1500) }) ??
      parseMacHardwareModelOutput({ systemProfiler: runQuery("system_profiler", ["SPHardwareDataType"], 2500) }) ??
      parseMacHardwareModelOutput({ sysctlHwModel: runQuery("sysctl", ["-n", "hw.model"], 1000) });
  } else if (process.platform === "linux") {
    try { detected = sanitizeModel(fs.readFileSync("/sys/devices/virtual/dmi/id/product_name", "utf8")); } catch {}
  }
  return (cachedModel = detected ?? null) ?? undefined;
}

export function collectDeviceSystemInfo(): DeviceSystemInfo {
  if (!cachedStatic) {
    const model = detectHardwareModel();
    cachedStatic = { platform: os.platform(), arch: os.arch(), release: os.release(), cpu: os.cpus()[0]?.model ?? "", memoryBytes: os.totalmem(), ...(model ? { model } : {}) };
  }
  return { hostname: os.hostname(), ...cachedStatic, ips: collectDeviceIps() };
}
