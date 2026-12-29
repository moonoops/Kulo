import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fail } from "./manifest.js";

const run = promisify(execFile);
const appRequirement = [
  'anchor apple generic', 'identifier "io.kulo.desktop"', 'certificate leaf[subject.OU] = "6R3VSV5MYW"',
  'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
].join(" and ");

export async function checkMacSignature(bundle: string): Promise<void> {
  try {
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { timeout: 90_000 });
    await run("/usr/bin/codesign", ["--verify", "--strict", "-R=" + appRequirement, bundle], { timeout: 30_000 });
  } catch { fail("invalid_bundle_signature", "无法确认 Kulo 正式签名。请保留当前数据，改用已验证的正式版本。"); }
}

export async function copyMacApplication(source: string, destination: string): Promise<void> {
  await run("/usr/bin/ditto", [source, destination], { timeout: 180_000 });
}
