import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { KULO_VERSION } from "@kulo/protocol";
import { ensureConnectorBinary } from "../packages/desktop/scripts/ensure-connector.mjs";
import { readUpdateTrustFile, resolveTempBaseDir } from "../packages/desktop/scripts/payload.mjs";
import { extractZipArchive } from "../packages/hub/scripts/ensure-llama-runtime.mjs";
import { assertNewTag, releaseNotes, releaseTag, verifyReleaseFiles } from "../scripts/desktop-release.mjs";
import { useTempDir } from "./helpers/temp-env.js";

describe("desktop release on main", () => {
  it("keeps KULO_VERSION, root package.json, workspace packages, and CHANGELOG aligned", () => {
    const rootVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
    expect(rootVersion).toBe(KULO_VERSION);
    for (const dir of readdirSync("packages", { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const pkgVersion = JSON.parse(readFileSync(join("packages", dir.name, "package.json"), "utf8")).version;
      expect(pkgVersion, `packages/${dir.name}/package.json`).toBe(KULO_VERSION);
    }
    const notes = releaseNotes(readFileSync("CHANGELOG.md", "utf8"), `v${KULO_VERSION}`);
    expect(notes).toContain("### 新功能与升级");
    expect(notes).toContain("### 优化与修复");
  });

  it("checks the entire push before any build and publishes only the verified commit", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    expect(workflow).toContain("on:\n  push:\n    branches: [main]");
    expect(workflow).not.toMatch(/BUILD_KIND|preview-|workflow_dispatch|github\.ref_name|^    tags:/m);
    expect(workflow).toContain("BEFORE_SHA: ${{ github.event.before }}");
    expect(workflow).toContain("needs: check-version\n    if: needs.check-version.outputs.tag != ''");
    expect(workflow).toContain("needs: build-macos-cleanup");
    expect(workflow).toContain("needs: [check-version, build-desktop, verify-mac-release]");
    expect(workflow).toContain("node packages/desktop/scripts/ensure-connector.mjs");
    expect(workflow).toContain('KULO_REQUIRE_CONNECTOR: "1"');
    expect(workflow).toContain("name: Upload release files\n        uses: actions/upload-artifact@");
    expect(workflow).toContain("name: release-${{ matrix.platform }}-${{ matrix.arch }}");
    expect(workflow).toContain('gh release create "$RELEASE_TAG"');
    expect(workflow).toContain('--target "$GITHUB_SHA"');
    expect(workflow).toContain("needs: [check-version, publish-release]");
    expect(workflow).toContain('[[ "$latest" == "$RELEASE_TAG" ]]');
    expect(workflow).toContain("for file in latest.json.sig latest.json");
  });

  it("compares a push with its original tree, even if its last commit only changed code", () => {
    const cwd = useTempDir();
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet");
    mkdirSync(join(cwd, "packages/desktop"), { recursive: true });
    const snapshot = (version: string) => {
      for (const file of ["package.json", "packages/desktop/package.json"]) {
        writeFileSync(join(cwd, file), JSON.stringify({ version }));
      }
      git("add", "package.json", "packages/desktop/package.json");
      return git("write-tree");
    };
    const before = snapshot("0.2.0");
    const bumped = snapshot("0.2.1");
    writeFileSync(join(cwd, "code.js"), "export default 1;");
    let seq = 0;
    const plan = (sha: string) => {
      const output = join(cwd, `result-${sha}-${++seq}`);
      execFileSync(process.execPath, [resolve("scripts/desktop-release.mjs"), "plan"], {
        cwd, env: { ...process.env, BEFORE_SHA: sha, GITHUB_OUTPUT: output },
      });
      return readFileSync(output, "utf8").trim();
    };
    expect(plan(before)).toBe("tag=v0.2.1");
    expect(plan(bumped)).toBe("tag=");
    // When prior releases are tagged (e.g. v0.2.0) and v0.2.1 is not yet tagged, a CI fix commit still releases v0.2.1, then skips once v0.2.1 is tagged.
    git("commit", "-m", "v0.2.1");
    git("tag", "v0.2.0", before);
    expect(plan(bumped)).toBe("tag=v0.2.1");
    git("tag", "v0.2.1");
    expect(plan(bumped)).toBe("tag=");
  });

  it("only allows increasing, consistent stable versions and never replaces an existing tag", () => {
    expect(releaseTag("0.2.9", "0.2.10", "0.2.10")).toBe("v0.2.10");
    expect(releaseTag("0.2.1", "0.2.1", "0.2.1", "0.2.0")).toBe("v0.2.1");
    expect(() => releaseTag("0.2.0", "0.2.1", "0.2.0")).toThrow(/一致/);
    expect(() => releaseTag("0.2.1", "0.2.0", "0.2.0")).toThrow(/回退/);
    for (const version of ["0.2.1-rc.1", "0.02.1", "v0.2.1", "0.2.1\nother=x"]) {
      expect(() => releaseTag("0.2.0", version, version)).toThrow(/X.Y.Z/);
    }
    expect(() => assertNewTag("v0.2.1", ["v0.2.0", "v0.2.1-rc.1"])).not.toThrow();
    for (const tag of ["v0.2.1", "v0.2.10"]) {
      expect(() => assertNewTag("v0.2.1", [tag])).toThrow(/相同或更高/);
    }
  });

  it("requires both Linux runtimes, macOS archives, Windows setup, all checksums and a single version", async () => {
    const dir = useTempDir();
    const add = (name: string) => {
      writeFileSync(join(dir, name), name);
      const hash = createHash("sha256").update(name).digest("hex");
      writeFileSync(join(dir, name + ".sha256"), hash + "  " + name + "\n");
    };
    for (const name of [
      "Kulo-0.2.1-darwin-arm64.dmg", "Kulo-0.2.1-darwin-arm64.zip",
      "Kulo-0.2.1-linux-amd64.deb", "Kulo-0.2.1-linux-arm64.deb",
      "Kulo-Runtime-0.2.1-linux-x64.tar.gz", "Kulo-Runtime-0.2.1-linux-arm64.tar.gz",
    ]) add(name);
    const verify = () => verifyReleaseFiles(dir, "0.2.1");
    const setup = "Kulo-Setup-0.2.1-win32-x64.exe";
    await expect(verify()).rejects.toThrow(/win32-x64/);
    add(setup);
    await verify();
    add("Kulo-0.2.1-linux-x64.AppImage");
    await verify();
    writeFileSync(join(dir, setup), "corrupted");
    await expect(verify()).rejects.toThrow(/校验失败/);
    unlinkSync(join(dir, setup + ".sha256"));
    await expect(verify()).rejects.toThrow(/缺少/);
    add(setup);
    add("Kulo-0.2.0-darwin-arm64.zip");
    await expect(verify()).rejects.toThrow(/非本次/);
  });

  it("uses only the exact release's changelog section", () => {
    const log = "# Changelog\n## v0.2.10 (date)\nnew\n\n## v0.2.1 (date)\n### 优化与修复\n- 说明\n\n## v0.2.0\nold\n";
    expect(releaseNotes(log, "v0.2.1")).toBe("### 优化与修复\n- 说明");
    expect(releaseNotes(log, "v0.2.2")).toBe("");
  });

  it("falls back to keyId 'default' when KULO_RELEASE_KEY_ID is empty and verifies connector SHA-256", async () => {
    const dir = useTempDir();
    const { publicKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const trustOut = join(dir, "trust.json");
    execFileSync(process.execPath, [resolve("packages/desktop/scripts/release-feed.mjs"), "trust", "--out", trustOut], {
      env: { ...process.env, KULO_RELEASE_PUBLIC_KEY: pubPem, KULO_RELEASE_KEY_ID: "", KULO_R2_PUBLIC_URL: "" },
    });
    const parsed = JSON.parse(readFileSync(trustOut, "utf8"));
    expect(Object.keys(parsed.keys)).toEqual(["default"]);
    await expect(readUpdateTrustFile(trustOut)).resolves.toMatchObject({
      keys: { default: expect.stringContaining("BEGIN PUBLIC KEY") },
    });

    const payload = Buffer.from("verified-connector-binary");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const manifestPath = join(dir, "connector-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      formatVersion: 1,
      binaries: { "linux-x64": { filename: "kulo-connector-linux-x64", sha256 } },
    }));
    await expect(ensureConnectorBinary({
      platform: "linux", arch: "x64", workspaceRoot: dir, manifestPath, baseUrl: "https://releases.kulo.dev",
      fetch: async () => new Response(Buffer.from("tampered"), { status: 200 }),
    })).rejects.toThrow(/SHA-256/);

    const ok = await ensureConnectorBinary({
      platform: "linux", arch: "x64", workspaceRoot: dir, manifestPath, baseUrl: "https://releases.kulo.dev",
      fetch: async () => new Response(payload, { status: 200 }),
    });
    expect(ok.cached).toBe(false);
    expect(readFileSync(ok.path)).toEqual(payload);
    const cached = await ensureConnectorBinary({
      platform: "linux", arch: "x64", workspaceRoot: dir, manifestPath, baseUrl: "https://releases.kulo.dev",
      fetch: async () => { throw new Error("should not refetch"); },
    });
    expect(cached.cached).toBe(true);

    // Cross-drive Windows runner (workspace on D:\, os.tmpdir() on C:\) stages on D:\ via RUNNER_TEMP or sibling .kulo-tmp.
    expect(resolveTempBaseDir("D:\\a\\Kulo\\Kulo", "win32", { RUNNER_TEMP: "D:\\a\\_temp" })).toBe("D:\\a\\_temp");
    expect(resolveTempBaseDir("D:\\a\\Kulo\\Kulo", "win32", {})).toBe("D:\\a\\Kulo\\.kulo-tmp");

    // Pure Node ZIP extraction works without PowerShell Expand-Archive (immune to Windows RUNNER~1 short-path bugs).
    const zipSrc = join(dir, "sample.zip");
    const zipIn = join(dir, "zip-in");
    mkdirSync(zipIn, { recursive: true });
    writeFileSync(join(zipIn, "llama-server.exe"), "MZ-fake-pe-payload");
    execFileSync("zip", ["-q", "-j", zipSrc, join(zipIn, "llama-server.exe")]);
    const zipOut = join(dir, "RUNNER~1", "extract");
    await extractZipArchive(zipSrc, zipOut);
    expect(readFileSync(join(zipOut, "llama-server.exe"), "utf8")).toBe("MZ-fake-pe-payload");
  });
});
