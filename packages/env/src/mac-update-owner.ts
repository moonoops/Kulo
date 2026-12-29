import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseReleaseSemver } from "@kulo/protocol";

const run = promisify(execFile);

// Called only after assertMacReplacement has verified the installed app and
// the staged candidate. Never take an executable or a prompt from the client.
export async function authorizeMacUpdate(target: string, version: string, sha256: string): Promise<boolean> {
  if (process.platform !== "darwin" || !parseReleaseSemver(version) || version.trim() !== version ||
      !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("无法核对本机更新请求。");
  const helper = join(target, "Contents/Resources/runtime/kulo-owner-auth");
  const subject = `Kulo v${version} (SHA-256 ${sha256.slice(0, 16)}…)`;
  const reason = Intl.DateTimeFormat().resolvedOptions().locale.startsWith("zh")
    ? `确认安装 ${subject} 并重新启动应用。`
    : `Install ${subject} and restart the application.`;
  try {
    const { stdout } = await run(helper, [reason], {
      cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeout: 120_000, maxBuffer: 1024,
    });
    if (stdout === "approved\n") return true;
    if (stdout === "cancelled\n") return false;
  } catch {
    throw new Error("未能完成 macOS 本机身份验证，未安装更新。");
  }
  throw new Error("无法核对 macOS 本机身份验证结果，未安装更新。");
}
