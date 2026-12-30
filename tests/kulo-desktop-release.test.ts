import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertNewTag, releaseNotes, releaseTag, verifyReleaseFiles } from "../scripts/desktop-release.mjs";
import { useTempDir } from "./helpers/temp-env.js";

describe("desktop release on main", () => {
  it("checks the entire push before any build and publishes only the verified commit", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    expect(workflow).toContain("on:\n  push:\n    branches: [main]");
    expect(workflow).not.toMatch(/BUILD_KIND|preview-|workflow_dispatch|github\.ref_name|^    tags:/m);
    expect(workflow).toContain("BEFORE_SHA: ${{ github.event.before }}");
    expect(workflow).toContain("needs: check-version\n    if: needs.check-version.outputs.tag != ''");
    expect(workflow).toContain("needs: build-macos-cleanup");
    expect(workflow).toContain("needs: [check-version, build-desktop, verify-mac-release]");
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
    const plan = (sha: string) => {
      const output = join(cwd, "result-" + sha);
      execFileSync(process.execPath, [resolve("scripts/desktop-release.mjs"), "plan"], {
        cwd, env: { ...process.env, BEFORE_SHA: sha, GITHUB_OUTPUT: output },
      });
      return readFileSync(output, "utf8").trim();
    };
    expect(plan(before)).toBe("tag=v0.2.1");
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
});
