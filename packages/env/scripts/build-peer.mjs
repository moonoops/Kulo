import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";

const pkgDir = fileURLToPath(new URL("../", import.meta.url));
const MACHO_MAGICS = new Set([0xcafebabe, 0xcafebabf, 0xcffaedfe, 0xfeedfacf]);

export async function buildPeer(options = {}) {
  const outfile = path.resolve(options.outfile ?? path.join(pkgDir, "dist", "peer.mjs"));
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const srcFile = path.join(pkgDir, "native", "macos-worker-cleanup.c");
  let macBin = "";
  const prebuilt = (options.macCleanupPrebuilt ?? process.env.KULO_MACOS_CLEANUP_PREBUILT)?.trim();
  if (process.platform === "darwin") {
    const helper = path.join(path.dirname(outfile), "macos-worker-cleanup");
    execFileSync("/usr/bin/clang", ["-O2", "-Wall", "-Wextra", "-Werror", "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=11.0", srcFile, "-o", helper]);
    macBin = fs.readFileSync(helper).toString("base64");
  } else if (prebuilt) {
    const resolved = path.resolve(prebuilt), bytes = fs.readFileSync(resolved);
    if (bytes.length < 4) throw new Error(`预构建 macOS 清理程序无效：${resolved}`);
    if (!MACHO_MAGICS.has(bytes.readUInt32BE(0))) throw new Error(`预构建 macOS 清理程序不是有效的 Mach-O 二进制：${resolved}`);
    macBin = bytes.toString("base64");
  }
  await build({
    absWorkingDir: pkgDir, entryPoints: [path.join(pkgDir, "src", "peer-entry.ts")],
    bundle: true, platform: "node", format: "esm", target: "node22", outfile,
    external: ["undici", "@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-env", "ws", "agent-browser", "agent-desktop"],
    define: {
      KULO_WINDOWS_SANDBOX_SOURCE: JSON.stringify(fs.readFileSync(new URL("../native/windows-sandbox.ps1", import.meta.url), "utf8")),
      KULO_MACOS_CLEANUP_SOURCE: JSON.stringify(fs.readFileSync(srcFile, "utf8")),
      KULO_MACOS_CLEANUP_BINARY: JSON.stringify(macBin),
    },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildPeer();
