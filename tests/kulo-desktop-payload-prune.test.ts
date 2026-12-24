import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createReleaseManifest, verifyRelease, writeReleaseManifest } from "@kulo/recovery";
import {
  assertClosedLinks, prepareAgentClis, preserveConnectorBroker,
} from "../packages/desktop/scripts/package.mjs";
import {
  isDisposableBuildArtifact, isPrunablePlatformPackageName,
  pruneAgentDesktopBinaries, pruneBundledPlatformPackages,
  pruneNodeModulesBuildArtifacts, stripForeignConnectorBinaries,
} from "../packages/desktop/scripts/payload-prune.mjs";
import { readJson, useTempDir, writeFile, writeTree } from "./helpers/temp-env.js";

const execFileAsync = promisify(execFile);
const j = path.join;
const ex = fs.existsSync;
const ln = fs.symlinkSync;
const urlPath = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const td = () => useTempDir("kulo-prune-");

describe("desktop payload Layer-1 pruning guardrails", () => {
  it("matches only intended platform binary packages and disposable build artifacts", () => {
    expect(isPrunablePlatformPackageName("@anthropic-ai/claude-agent-sdk-darwin-arm64")).toBe(true);
    expect(isPrunablePlatformPackageName("@anthropic-ai/claude-agent-sdk-win32-x64")).toBe(true);
    expect(isPrunablePlatformPackageName("@agent-browser/cli-darwin-arm64")).toBe(true);
    expect(isPrunablePlatformPackageName("@agent-browser/cli-linux-x64-musl")).toBe(true);
    expect(isPrunablePlatformPackageName("@anthropic-ai/claude-agent-sdk")).toBe(false);
    expect(isPrunablePlatformPackageName("agent-browser")).toBe(false);
    expect(isPrunablePlatformPackageName("@earendil-works/pi-env")).toBe(false);

    for (const f of ["index.d.ts", "a.d.mts", "b.d.cts", "app.js.map", "mod.mjs.map", "cjs.cjs.map", "types.d.ts.map", "ui.css.map"]) {
      expect(isDisposableBuildArtifact(f), f).toBe(true);
    }
    for (const keep of ["SKILL.md", "README.md", "LICENSE", "pi-images.wasm", "index.js", "charmap.map", "model.onnx"]) {
      expect(isDisposableBuildArtifact(keep), keep).toBe(false);
    }
  });

  it("prunes Claude & agent-browser platform packages in pnpm isolated layout while keeping main SDK and pi-env", async () => {
    const stage = td();
    const claudeParent = "node_modules/.pnpm/@anthropic-ai+claude-agent-sdk@0.3.353/node_modules/@anthropic-ai";
    const claudePlat = "node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-darwin-arm64@0.3.353/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64";
    const brParent = "node_modules/.pnpm/agent-browser@0.45.1/node_modules/@agent-browser";
    const brPlat = "node_modules/.pnpm/@agent-browser+cli-darwin-arm64@0.45.1/node_modules/@agent-browser/cli-darwin-arm64";
    const piEnvRoot = "node_modules/.pnpm/@earendil-works+pi-env@1.10.0/node_modules/@earendil-works/pi-env";
    const piTargets = [
      "darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64",
      "android-arm64", "android-x64", "windows-arm64", "windows-x64",
    ];
    const files: Record<string, string> = {
      "package.json": '{"name":"@kulo/desktop","type":"module"}',
      [`${claudeParent}/claude-agent-sdk/package.json`]: '{"name":"@anthropic-ai/claude-agent-sdk","version":"0.3.353"}',
      [`${claudeParent}/claude-agent-sdk/sdk.mjs`]: "export const query = () => {};\n",
      [`${claudePlat}/package.json`]: '{"name":"@anthropic-ai/claude-agent-sdk-darwin-arm64","version":"0.3.353"}',
      [`${claudePlat}/claude`]: "322mb-dead-binary",
      "node_modules/.pnpm/agent-browser@0.45.1/node_modules/agent-browser/package.json": '{"name":"agent-browser","version":"0.45.1"}',
      [`${brPlat}/package.json`]: '{"name":"@agent-browser/cli-darwin-arm64","version":"0.45.1"}',
      [`${brPlat}/bin/agent-browser`]: "21mb-duplicate-binary",
      [`${piEnvRoot}/package.json`]: '{"name":"@earendil-works/pi-env","version":"1.10.0"}',
    };
    for (const t of piTargets) {
      files[`${piEnvRoot}/bin/pi-env-${t}/${t.startsWith("windows-") ? "pi-env.exe" : "pi-env"}`] = `daemon-${t}`;
    }
    writeTree(stage, files);
    fs.mkdirSync(j(stage, brParent), { recursive: true });
    fs.mkdirSync(j(stage, "node_modules/.pnpm/node_modules/@anthropic-ai"), { recursive: true });
    fs.mkdirSync(j(stage, "node_modules/.pnpm/node_modules/@agent-browser"), { recursive: true });

    ln(path.relative(j(stage, claudeParent), j(stage, claudePlat)), j(stage, `${claudeParent}/claude-agent-sdk-darwin-arm64`), "dir");
    ln(path.relative(j(stage, brParent), j(stage, brPlat)), j(stage, `${brParent}/cli-darwin-arm64`), "dir");
    ln(path.relative(j(stage, "node_modules/.pnpm/node_modules/@anthropic-ai"), j(stage, claudePlat)),
      j(stage, "node_modules/.pnpm/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64"), "dir");
    ln(path.relative(j(stage, "node_modules/.pnpm/node_modules/@agent-browser"), j(stage, brPlat)),
      j(stage, "node_modules/.pnpm/node_modules/@agent-browser/cli-darwin-arm64"), "dir");

    await assertClosedLinks(stage);
    const res = await pruneBundledPlatformPackages(stage);
    expect(res.removedPackages).toEqual([
      "@agent-browser/cli-darwin-arm64",
      "@anthropic-ai/claude-agent-sdk-darwin-arm64",
    ]);
    expect(res.removedLinks).toHaveLength(4);
    expect(ex(j(stage, claudePlat))).toBe(false);
    expect(ex(j(stage, "node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-darwin-arm64@0.3.353"))).toBe(false);
    expect(ex(j(stage, brPlat))).toBe(false);
    expect(ex(j(stage, `${claudeParent}/claude-agent-sdk/sdk.mjs`))).toBe(true);
    for (const t of piTargets) {
      expect(ex(j(stage, `${piEnvRoot}/bin/pi-env-${t}/${t.startsWith("windows-") ? "pi-env.exe" : "pi-env"}`))).toBe(true);
    }
    await assertClosedLinks(stage);
    // Idempotent second run
    expect(await pruneBundledPlatformPackages(stage)).toEqual({ removedPackages: [], removedLinks: [] });
  });

  it("prunes hoisted/materialized Windows layouts and never masks unrelated dangling or external symlinks", async () => {
    const winStage = td();
    writeTree(winStage, {
      "node_modules/@anthropic-ai/claude-agent-sdk/package.json": '{"name":"@anthropic-ai/claude-agent-sdk"}',
      "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/package.json": '{"name":"@anthropic-ai/claude-agent-sdk-win32-x64"}',
      "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe": "dead-exe",
      "node_modules/agent-browser/node_modules/@agent-browser/cli-win32-x64-msvc/package.json": '{"name":"@agent-browser/cli-win32-x64-msvc"}',
    });
    const winRes = await pruneBundledPlatformPackages(winStage);
    expect(winRes.removedPackages).toEqual([
      "@agent-browser/cli-win32-x64-msvc",
      "@anthropic-ai/claude-agent-sdk-win32-x64",
    ]);
    expect(ex(j(winStage, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"))).toBe(true);
    expect(ex(j(winStage, "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64"))).toBe(false);

    // Unrelated broken symlink MUST fail, never get silently swept
    const brokenStage = td();
    writeTree(brokenStage, {
      "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json": '{"name":"@anthropic-ai/claude-agent-sdk-darwin-arm64"}',
    });
    ln("./missing-target", j(brokenStage, "node_modules/unrelated-broken"));
    await expect(pruneBundledPlatformPackages(brokenStage)).rejects.toThrow("悬空符号链接");

    // External escape symlink MUST fail and leave external target intact
    const outside = td();
    writeFile(j(outside, "secret.txt"), "keep-safe");
    const escStage = td();
    writeTree(escStage, {
      "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json": '{"name":"@anthropic-ai/claude-agent-sdk-darwin-arm64"}',
    });
    ln(outside, j(escStage, "node_modules/escape-link"), "dir");
    await expect(pruneBundledPlatformPackages(escStage)).rejects.toThrow("指向包外");
    expect(fs.readFileSync(j(outside, "secret.txt"), "utf8")).toBe("keep-safe");
  });

  it("protects hardlinked pnpm store files when unlinking staged artifacts and rewriting CLI manifests", async () => {
    const store = td();
    const storeClaudeBin = j(store, "claude-bin");
    const storeDts = j(store, "index.d.ts");
    const storeBrManifest = j(store, "agent-browser-pkg.json");
    writeFile(storeClaudeBin, "store-claude-bytes", 0o755);
    writeFile(storeDts, "export type X = 1;\n", 0o644);
    const origManifest = '{"name":"agent-browser","bin":{"agent-browser":"bin/agent-browser.js"}}\n';
    writeFile(storeBrManifest, origManifest, 0o644);

    const stage = td();
    writeTree(stage, {
      "package.json": '{"name":"env-stage"}',
      "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json": '{"name":"@anthropic-ai/claude-agent-sdk-darwin-arm64"}',
      "node_modules/agent-browser/bin/agent-browser.js": "#!/usr/bin/env node\n",
      "node_modules/agent-browser/scripts/native.js": [
        "export const nativeTarget = (p, a) => ({ binaryName: `agent-browser-${p}-${a}` });",
        "export const findNativeBinary = (d) => `${d}/../@agent-browser/cli-darwin-arm64/bin/agent-browser`;",
      ].join("\n"),
      "node_modules/@agent-browser/cli-darwin-arm64/package.json": '{"name":"@agent-browser/cli-darwin-arm64"}',
      "node_modules/@agent-browser/cli-darwin-arm64/bin/agent-browser": "native-browser-bin",
      "node_modules/agent-desktop/package.json": '{"name":"agent-desktop","bin":{"agent-desktop":"bin/agent-desktop"}}',
      "node_modules/agent-desktop/bin/agent-desktop": "#!/bin/sh\n",
      "node_modules/agent-desktop/bin/agent-desktop-darwin-arm64": "mac-arm64",
      "node_modules/agent-desktop/bin/agent-desktop-macos-helper-darwin-arm64": "mac-helper",
      "node_modules/some-lib/index.js": "export const x = 1;\n",
    });
    fs.linkSync(storeClaudeBin, j(stage, "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"));
    fs.linkSync(storeDts, j(stage, "node_modules/some-lib/index.d.ts"));
    fs.linkSync(storeBrManifest, j(stage, "node_modules/agent-browser/package.json"));

    await prepareAgentClis(stage, { platform: "darwin", arch: "arm64" });
    await pruneBundledPlatformPackages(stage);
    await pruneAgentDesktopBinaries(j(stage, "node_modules/agent-desktop"), { platform: "darwin", arch: "arm64", stageRoot: stage });
    await pruneNodeModulesBuildArtifacts(stage);

    expect(fs.readFileSync(storeClaudeBin, "utf8")).toBe("store-claude-bytes");
    expect(fs.readFileSync(storeDts, "utf8")).toBe("export type X = 1;\n");
    expect(fs.readFileSync(storeBrManifest, "utf8")).toBe(origManifest);
  });

  it("strips foreign connectors, deduplicates agent-browser (including musl & win32-arm64), trims agent-desktop, and passes recovery verify", async () => {
    const root = td();
    const [source, stage] = [j(root, "source"), j(root, "stage")];
    writeTree(source, { "packages/hub/native/kulo-connector-darwin-arm64": "mac-broker" });
    fs.chmodSync(j(source, "packages/hub/native/kulo-connector-darwin-arm64"), 0o755);

    writeTree(stage, {
      "package.json": '{"name":"@kulo/desktop","type":"module"}',
      "dist/runtime.js": "export {};\n",
      "web/dist/index.html": "<html></html>",
      "node_modules/@kulo/hub/package.json": '{"name":"@kulo/hub","type":"module","main":"dist/index.js"}',
      "node_modules/@kulo/hub/dist/index.js": "export {};\n",
      "node_modules/@kulo/hub/dist/skills/demo/SKILL.md": "# Keep Skill Markdown\n",
      "node_modules/@kulo/hub/native/kulo-connector-darwin-arm64": "mac-broker",
      "node_modules/@kulo/hub/native/kulo-connector-linux-x64": "linux-x64-broker",
      "node_modules/@kulo/hub/native/kulo-connector-linux-arm64": "linux-arm64-broker",
      "node_modules/@kulo/hub/native/kulo-connector-win32-x64.exe": "win-broker",
      "node_modules/@kulo/hub/native/llama-manifest.json": '{"formatVersion":1}\n',
      "node_modules/@kulo/hub/native/kulo-vault-keychain.c": "int main(){return 0;}\n",
      "node_modules/agent-desktop/package.json": '{"name":"agent-desktop","bin":{"agent-desktop":"bin/agent-desktop"}}',
      "node_modules/agent-desktop/bin/agent-desktop": "#!/bin/sh\n",
      "node_modules/agent-desktop/bin/agent-desktop-darwin-arm64": "mac-arm64",
      "node_modules/agent-desktop/bin/agent-desktop-darwin-arm64.sha256": "aaa",
      "node_modules/agent-desktop/bin/agent-desktop-darwin-x64": "mac-x64",
      "node_modules/agent-desktop/bin/agent-desktop-linux-x64": "lin-x64",
      "node_modules/agent-desktop/bin/agent-desktop-linux-arm64": "lin-arm64",
      "node_modules/agent-desktop/bin/agent-desktop-win32-x64.exe": "win-x64",
      "node_modules/agent-desktop/bin/agent-desktop-win32-arm64.exe": "win-arm64",
      "node_modules/agent-desktop/bin/agent-desktop-macos-helper-darwin-arm64": "helper-arm64",
      "node_modules/agent-desktop/bin/agent-desktop-macos-helper-darwin-x64": "helper-x64",
      "node_modules/agent-browser/package.json": '{"name":"agent-browser","bin":{"agent-browser":"bin/agent-browser.js"}}',
      "node_modules/agent-browser/bin/agent-browser.js": "#!/usr/bin/env node\n",
      "node_modules/agent-browser/scripts/native.js": [
        "export const nativeTarget = () => ({ binaryName: 'agent-browser-darwin-arm64' });",
        "export const findNativeBinary = (d) => `${d}/../@agent-browser/cli-darwin-arm64/bin/agent-browser`;",
      ].join("\n"),
      "node_modules/@agent-browser/cli-darwin-arm64/package.json": '{"name":"@agent-browser/cli-darwin-arm64"}',
      "node_modules/@agent-browser/cli-darwin-arm64/bin/agent-browser": "browser-arm64",
      "node_modules/openai/index.js": "export default {};\n",
      "node_modules/openai/index.d.ts": "export declare const x: number;\n",
      "node_modules/openai/index.js.map": '{"version":3}',
      "node_modules/openai/LICENSE": "Apache-2.0",
      "node_modules/openai/charmap.map": "keep-non-js-map",
    });
    for (const f of ["kulo-connector-darwin-arm64", "kulo-connector-linux-x64", "kulo-connector-linux-arm64", "kulo-connector-win32-x64.exe"]) {
      fs.chmodSync(j(stage, "node_modules/@kulo/hub/native", f), 0o755);
    }
    fs.mkdirSync(j(stage, "node_modules/.bin"), { recursive: true });
    ln("../agent-browser/bin/agent-browser.js", j(stage, "node_modules/.bin/agent-browser"));
    ln("../agent-desktop/bin/agent-desktop", j(stage, "node_modules/.bin/agent-desktop"));

    await preserveConnectorBroker(stage, { workspaceRoot: source, platform: "darwin", arch: "arm64", required: true });
    expect(fs.readdirSync(j(stage, "node_modules/@kulo/hub/native")).sort()).toEqual([
      "kulo-connector-darwin-arm64",
      "kulo-vault-keychain.c",
      "llama-manifest.json",
    ]);

    await prepareAgentClis(stage, { platform: "darwin", arch: "arm64" });
    await pruneBundledPlatformPackages(stage);
    await pruneAgentDesktopBinaries(j(stage, "node_modules/agent-desktop"), { platform: "darwin", arch: "arm64", stageRoot: stage });
    const buildPrune = await pruneNodeModulesBuildArtifacts(stage);

    expect(buildPrune.removedFiles).toBe(2);
    expect(ex(j(stage, "node_modules/@agent-browser/cli-darwin-arm64"))).toBe(false);
    expect(ex(j(stage, "node_modules/agent-browser/bin/agent-browser-darwin-arm64"))).toBe(true);
    expect(ex(j(stage, "node_modules/agent-browser/bin/agent-browser.js"))).toBe(true);
    expect(fs.readdirSync(j(stage, "node_modules/agent-desktop/bin")).sort()).toEqual([
      "agent-desktop",
      "agent-desktop-darwin-arm64",
      "agent-desktop-macos-helper",
    ]);
    expect(ex(j(stage, "node_modules/@kulo/hub/dist/skills/demo/SKILL.md"))).toBe(true);
    expect(ex(j(stage, "node_modules/openai/LICENSE"))).toBe(true);
    expect(ex(j(stage, "node_modules/openai/charmap.map"))).toBe(true);
    await assertClosedLinks(stage);

    // Reject symlinked native directory in stripForeignConnectorBinaries
    const badStage = td();
    const extNative = td();
    fs.mkdirSync(j(badStage, "node_modules/@kulo/hub"), { recursive: true });
    ln(extNative, j(badStage, "node_modules/@kulo/hub/native"), "dir");
    await expect(stripForeignConnectorBinaries(j(badStage, "node_modules/@kulo/hub/native"), "kulo-connector-darwin-arm64", badStage))
      .rejects.toThrow("普通目录");

    // Verify Windows arm64 x64-fallback & Linux musl binaryName alignment in prepareAgentClis
    for (const [plat, arch, targetBin] of [
      ["win32", "arm64", "agent-browser-win32-x64.exe"],
      ["linux", "x64", "agent-browser-linux-musl-x64"],
    ] as const) {
      const fx = td();
      writeTree(fx, {
        "package.json": '{"name":"fx"}',
        "node_modules/agent-browser/package.json": '{"name":"agent-browser","bin":{"agent-browser":"bin/agent-browser.js"}}',
        "node_modules/agent-browser/scripts/native.js": [
          `export const nativeTarget = () => ({ binaryName: ${JSON.stringify(targetBin)} });`,
          "export const findNativeBinary = (d) => `${d}/../@agent-browser/cli/bin/agent-browser`;",
        ].join("\n"),
        "node_modules/@agent-browser/cli/bin/agent-browser": "bin-bytes",
        "node_modules/agent-desktop/package.json": '{"name":"agent-desktop","bin":{"agent-desktop":"bin/agent-desktop"}}',
        [`node_modules/agent-desktop/bin/agent-desktop-${plat}-${arch}${plat === "win32" ? ".exe" : ""}`]: "desk-bytes",
      });
      await prepareAgentClis(fx, { platform: plat, arch });
      expect(readJson<{ bin: Record<string, string> }>(fx, "node_modules/agent-browser/package.json").bin["agent-browser"])
        .toBe(`./bin/${targetBin}`);
      expect(ex(j(fx, "node_modules/agent-browser/bin", targetBin))).toBe(true);
    }

    // Verify Recovery manifest creation & full verification succeed on pruned payload
    const manifest = await createReleaseManifest(stage, {
      version: "0.2.0", kind: "custom", sourceTreeHash: "b".repeat(64), shellVersion: "0.2.0", checks: ["closed-dependencies"],
    });
    writeReleaseManifest(stage, manifest);
    await expect(verifyRelease(stage, manifest, { full: true })).resolves.toBeUndefined();
  });

  it("imports real @anthropic-ai/claude-agent-sdk and invokes external spawn callback without platform binary package", async () => {
    const findPkgRoot = (req: NodeRequire, name: string) => {
      let cur: string;
      try { cur = path.dirname(req.resolve(`${name}/package.json`)); }
      catch { cur = path.dirname(req.resolve(name)); }
      while (cur !== path.dirname(cur)) {
        const pj = j(cur, "package.json");
        if (ex(pj) && JSON.parse(fs.readFileSync(pj, "utf8")).name === name) return cur;
        cur = path.dirname(cur);
      }
      throw new Error(`Cannot locate package root for ${name}`);
    };
    const envReq = createRequire(urlPath("../packages/env/package.json"));
    const realSdkDir = findPkgRoot(envReq, "@anthropic-ai/claude-agent-sdk");
    const iso = td();
    const dstSdk = j(iso, "node_modules/@anthropic-ai/claude-agent-sdk");
    fs.cpSync(realSdkDir, dstSdk, { recursive: true });
    // Link peer dependencies (@anthropic-ai/sdk, @modelcontextprotocol/sdk, zod) without any claude-agent-sdk-* binary package
    const sdkReq = createRequire(j(realSdkDir, "package.json"));
    for (const peer of ["@anthropic-ai/sdk", "@modelcontextprotocol/sdk", "zod"]) {
      const peerDir = findPkgRoot(sdkReq, peer);
      const target = j(iso, "node_modules", peer);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      ln(peerDir, target, "dir");
    }
    expect(fs.readdirSync(j(iso, "node_modules/@anthropic-ai"))).toEqual(["claude-agent-sdk", "sdk"]);

    const fakeClaude = j(iso, "fake-external-claude");
    writeFile(fakeClaude, "#!/bin/sh\nexit 0\n", 0o755);
    writeFile(j(iso, "package.json"), '{"type":"module"}\n');

    const probeCode = [
      "import { query } from '@anthropic-ai/claude-agent-sdk';",
      "let spawnedCmd = null, errMsg = '';",
      "try {",
      "  const q = query({",
      "    prompt: 'ping',",
      "    options: {",
      `      pathToClaudeCodeExecutable: ${JSON.stringify(fakeClaude)},`,
      "      spawnClaudeCodeProcess: (spec) => { spawnedCmd = spec.command; throw new Error('INTERCEPTED_EXTERNAL_SPAWN'); },",
      "    },",
      "  });",
      "  for await (const _ of q) {}",
      "} catch (e) { errMsg = String(e?.message ?? e); }",
      "if (spawnedCmd !== " + JSON.stringify(fakeClaude) + " || !errMsg.includes('INTERCEPTED_EXTERNAL_SPAWN')) {",
      "  throw new Error('Unexpected spawn probe outcome: ' + spawnedCmd + ' / ' + errMsg);",
      "}",
      // Negative control: omitting pathToClaudeCodeExecutable with empty PATH must fail to find bundled binary
      "let missingErr = '';",
      "try {",
      "  const q2 = query({ prompt: 'ping', options: { env: { PATH: '/nonexistent' } } });",
      "  for await (const _ of q2) {}",
      "} catch (e) { missingErr = String(e?.message ?? e); }",
      "if (!missingErr) throw new Error('Expected failure without external executable');",
      "console.log('CLAUDE_SDK_PRUNED_OK');",
    ].join("\n");

    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", probeCode], {
      cwd: iso,
      env: { PATH: "/usr/bin:/bin", HOME: iso },
      timeout: 15_000,
    });
    expect(stdout.trim()).toContain("CLAUDE_SDK_PRUNED_OK");
  });
});
