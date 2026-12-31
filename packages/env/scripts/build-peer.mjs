import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isBuiltin } from "node:module";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { generatedInputs, recordGenerated, standbyTrustBanner } from "./generated-runtime.mjs";

const pkgDir = fileURLToPath(new URL("../", import.meta.url));
const MACHO_MAGICS = new Set([0xcafebabe, 0xcafebabf, 0xcffaedfe, 0xfeedfacf]);

export async function buildPeer(options = {}) {
  const outfile = path.resolve(options.outfile ?? path.join(pkgDir, "dist", "peer.mjs"));
  const inputs = outfile === path.join(pkgDir, "dist", "peer.mjs") && generatedInputs(pkgDir);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const srcFile = path.join(pkgDir, "native", "macos-worker-cleanup.c");
  let macBin = "", nativeApps = "";
  const prebuilt = (options.macCleanupPrebuilt ?? process.env.KULO_MACOS_CLEANUP_PREBUILT)?.trim();
  if (process.platform === "darwin") {
    const helper = path.join(path.dirname(outfile), "macos-worker-cleanup");
    execFileSync("/usr/bin/clang", ["-O2", "-Wall", "-Wextra", "-Werror", "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=11.0", srcFile, "-o", helper]);
    macBin = fs.readFileSync(helper).toString("base64");
    const { buildNativeApplications } = await import("../../hub/scripts/build-native-applications.mjs");
    const scratch = fs.mkdtempSync(path.join(path.dirname(outfile), ".peer-native-"));
    try {
      const outputPath = path.join(scratch, "native-applications");
      await buildNativeApplications({ outputPath, universal: true });
      nativeApps = fs.readFileSync(outputPath).toString("base64");
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  } else if (prebuilt) {
    const resolved = path.resolve(prebuilt), bytes = fs.readFileSync(resolved);
    if (bytes.length < 4) throw new Error(`预构建 macOS 清理程序无效：${resolved}`);
    if (!MACHO_MAGICS.has(bytes.readUInt32BE(0))) throw new Error(`预构建 macOS 清理程序不是有效的 Mach-O 二进制：${resolved}`);
    macBin = bytes.toString("base64");
  }
  const trustFile = options.updateTrustFile ?? process.env.KULO_UPDATE_TRUST_FILE?.trim();
  const trust = trustFile && await (await import("../../desktop/scripts/payload.mjs")).readUpdateTrustFile(trustFile);
  const banner = { js: standbyTrustBanner(trust) };
  await build({
    absWorkingDir: pkgDir, entryPoints: [path.join(pkgDir, "src", "peer-entry.ts")],
    bundle: true, platform: "node", format: "esm", target: "node22", outfile, banner,
    external: ["undici", "@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-env", "ws", "agent-browser", "agent-desktop", "opusscript"],
    define: {
      KULO_NATIVE_APPLICATIONS_BINARY: JSON.stringify(nativeApps),
      KULO_WINDOWS_SANDBOX_SOURCE: JSON.stringify(fs.readFileSync(new URL("../native/windows-sandbox.ps1", import.meta.url), "utf8")),
      KULO_MACOS_CLEANUP_SOURCE: JSON.stringify(fs.readFileSync(srcFile, "utf8")),
      KULO_MACOS_CLEANUP_BINARY: JSON.stringify(macBin),
    },
  });
  const bootstrap = await build({
    absWorkingDir: pkgDir, entryPoints: [path.join(pkgDir, "src", "standby-bootstrap.ts")],
    bundle: true, platform: "node", format: "esm", target: "node22", metafile: true,
    // ws uses CommonJS for Node builtins. The bootstrap must run before npm
    // dependencies exist and may not load optional native modules from the host.
    banner: { js: banner.js + '\nimport { createRequire as bootstrapRequire } from "node:module"; const require = bootstrapRequire(import.meta.url);' },
    define: { "process.env.WS_NO_BUFFER_UTIL": "true", "process.env.WS_NO_UTF_8_VALIDATE": "true" },
    outfile: path.join(path.dirname(outfile), "standby-bootstrap.mjs"),
  });
  for (const output of Object.values(bootstrap.metafile.outputs)) {
    if (output.imports.some(({ path }) => !isBuiltin(path))) throw new Error("备用主机引导程序不能依赖外部模块。");
  }
  if (inputs) recordGenerated(pkgDir, inputs);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildPeer();
