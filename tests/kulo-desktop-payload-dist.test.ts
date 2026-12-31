import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pruneWorkspaceDist } from "../packages/desktop/scripts/payload.mjs";
import { generatedFiles, generatedInputs, generatedRecord } from "../packages/env/scripts/generated-runtime.mjs";
import { useTempDir, writeFile, writeJson, writeTree } from "./helpers/temp-env.js";

const j = path.join;
const tsc = path.resolve(import.meta.dirname, "../node_modules/typescript/bin/tsc");

function fixture(name = "desktop") {
  const root = useTempDir("kulo-emit-tests"), src = j(root, "workspace"), stage = j(root, "stage");
  const pkg = j(src, "packages", name), out = j(pkg, "dist"), dist = j(stage, "dist");
  writeJson(j(pkg, "tsconfig.json"), {
    compilerOptions: { module: "NodeNext", rootDir: "src", outDir: "dist", types: [], declaration: true, sourceMap: true },
    include: ["src/**/*.ts", "src/**/*.cts"],
  });
  writeTree(pkg, {
    "src/main.ts": "export const current = 1;",
    "src/internal/removed.ts": "export const obsolete = 1;",
    "src/example.test.ts": "export const test = 1;",
    "src/preload.cts": "export const preload = 1;",
  });
  const build = () => execFileSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: pkg, windowsHide: true });
  build();
  fs.unlinkSync(j(pkg, "src/internal/removed.ts"));
  build();
  fs.cpSync(out, dist, { recursive: true });
  const record = () => {
    writeTree(src, {
      "tsconfig.base.json": "{}", "pnpm-lock.yaml": "lock", "packages/env/package.json": "{}",
      "packages/protocol/package.json": "{}", "packages/protocol/src/index.ts": "source", "packages/protocol/dist/index.js": "protocol",
      "packages/env/scripts/build-peer.mjs": "builder", "packages/env/scripts/generated-runtime.mjs": "generator",
      "packages/env/native/macos-worker-cleanup.c": "c", "packages/env/native/windows-sandbox.ps1": "powershell",
      "packages/hub/scripts/build-native-applications.mjs": "builder", "packages/hub/native/kulo-native-applications.m": "objc",
      "packages/hub/native/kulo-native-applications.js": "jxa",
    });
    const result = generatedFiles(pkg, generatedInputs(pkg, "darwin"), "darwin");
    for (const dir of [out, dist]) writeJson(j(dir, generatedRecord), result);
  };
  return { src, pkg, out, stage, dist, build, record, prune: (plat = "darwin") => pruneWorkspaceDist(stage, stage, src, name, plat) };
}

describe("desktop workspace output", () => {
  it("drops a deleted module after rebuilding the same workspace without altering hard-linked inputs", async () => {
    const { out, dist, prune } = fixture();
    const stale = "internal/removed.js";
    fs.unlinkSync(j(dist, stale));
    fs.linkSync(j(out, stale), j(dist, stale));
    expect(fs.existsSync(j(dist, stale))).toBe(true);
    await prune();
    expect(fs.existsSync(j(dist, stale))).toBe(false);
    expect(fs.existsSync(j(dist, "internal"))).toBe(false);
    expect(fs.readFileSync(j(out, stale), "utf8")).toContain("obsolete");
    for (const file of ["main.js", "preload.cjs"]) expect(fs.readFileSync(j(dist, file))).toEqual(fs.readFileSync(j(out, file)));
    for (const file of ["main.d.ts", "main.js.map", "preload.d.cts", "example.test.js"]) expect(fs.existsSync(j(dist, file))).toBe(false);
    fs.unlinkSync(j(dist, "main.js"));
    await expect(prune()).rejects.toThrow(/缺少编译产物.*main\.js/);
    writeFile(j(dist, "main.js"), "old code");
    await expect(prune()).rejects.toThrow(/与当前源码不一致.*main\.js/);
  });

  it("drops old imported JSON from the deployed compiler output only, preserving current JSON and refusing unknown files", async () => {
    const { pkg, out, dist, build, prune } = fixture();
    const config = j(pkg, "tsconfig.json"), cfg = JSON.parse(fs.readFileSync(config, "utf8"));
    cfg.compilerOptions.resolveJsonModule = true;
    writeJson(config, cfg);
    for (const name of ["old", "current"]) {
      writeJson(j(pkg, "src/resources", name + ".json"), { name });
      writeFile(j(pkg, "src/main.ts"), 'import record = require("./resources/' + name + '.json"); export const current = record.name;');
      build();
      if (name === "old") fs.unlinkSync(j(pkg, "src/resources/old.json"));
    }
    fs.cpSync(out, dist, { recursive: true });
    await prune();
    expect(fs.existsSync(j(dist, "resources/old.json"))).toBe(false);
    expect(fs.existsSync(j(out, "resources/old.json"))).toBe(true);
    expect(fs.readFileSync(j(dist, "resources/current.json"))).toEqual(fs.readFileSync(j(out, "resources/current.json")));
    writeJson(j(dist, "extra.json"), {});
    await expect(prune()).rejects.toThrow(/未声明.*extra\.json/);
    fs.unlinkSync(j(dist, "extra.json"));
    for (const dir of [out, dist]) writeJson(j(dir, "package.json"), {});
    await expect(prune()).rejects.toThrow(/未声明.*package\.json/);
    fs.unlinkSync(j(dist, "package.json"));
    writeJson(j(dist, "resources/old.json"), { name: "not the compiled file" });
    await expect(prune()).rejects.toThrow(/未声明.*old\.json/);
  });

  it("blocks generated files with no build evidence even if workspace and stage match", async () => {
    const { out, dist, prune } = fixture("env");
    for (const dir of [out, dist]) writeTree(dir, { "peer.mjs": "old peer", "macos-worker-cleanup": "old native" });
    await expect(prune()).rejects.toThrow(/重新构建/);
  });

  it("removes macOS-only binaries from another platform without accepting unknown helpers", async () => {
    const { out, dist, pkg, prune } = fixture("hub");
    writeTree(pkg, { "skills/demo/SKILL.md": "skill" });
    writeTree(dist, { "skills/demo/SKILL.md": "skill" });
    for (const dir of [out, dist]) writeFile(j(dir, "kulo-native-applications"), "native");
    await prune("win32");
    expect(fs.existsSync(j(dist, "kulo-native-applications"))).toBe(false);
    expect(fs.existsSync(j(out, "kulo-native-applications"))).toBe(true);
    writeFile(j(dist, "macos-worker-cleanup"), "wrong package");
    await expect(prune("linux")).rejects.toThrow(/未声明/);
  });

  it("checks the Hub skills against their sources and rejects unknown native outputs", async () => {
    const { pkg, out, dist, record, prune } = fixture("hub");
    const checker = "skills/diagram-design/scripts/check-diagram.mjs";
    const clip = "assets/voice-previews/gpt-live/zh/marin.mp3";
    writeTree(pkg, { [checker]: "checker", "skills/diagram-design/SKILL.md": "skill", [clip]: "mp3-bytes" });
    fs.cpSync(j(pkg, "skills"), j(dist, "skills"), { recursive: true });
    fs.cpSync(j(pkg, "assets"), j(dist, "assets"), { recursive: true });
    for (const dir of [out, dist]) writeFile(j(dir, "kulo-native-applications"), "native");
    record();
    await prune();
    expect(fs.existsSync(j(dist, generatedRecord))).toBe(false);
    expect(fs.readFileSync(j(dist, checker), "utf8")).toBe("checker");
    expect(fs.readFileSync(j(dist, clip), "utf8")).toBe("mp3-bytes");
    expect(fs.readFileSync(j(dist, "kulo-native-applications"), "utf8")).toBe("native");
    writeFile(j(dist, "old-helper"), "old native");
    await expect(prune()).rejects.toThrow(/未声明.*old-helper/);
    fs.unlinkSync(j(dist, "old-helper"));
    fs.unlinkSync(j(dist, checker));
    await expect(prune()).rejects.toThrow(/缺少编译产物.*check-diagram/);
    writeFile(j(dist, checker), "checker");
    writeFile(j(pkg, "native/kulo-native-applications.js"), "changed");
    await expect(prune()).rejects.toThrow(/生成物.*重新构建/);
  });

  it("rejects an old peer after a source or dependency change, and detects jointly replaced outputs", async () => {
    const { src, pkg, out, dist, record, build, prune } = fixture("env");
    for (const dir of [out, dist]) writeTree(dir, { "peer.mjs": "peer", "standby-bootstrap.mjs": "bootstrap", "macos-worker-cleanup": "helper" });
    record();
    writeFile(j(pkg, "src/main.ts"), "export const current = 2;");
    build();
    fs.cpSync(out, dist, { recursive: true });
    await expect(prune()).rejects.toThrow(/生成物.*重新构建/);
    record();
    for (const file of ["packages/protocol/dist/index.js", "packages/env/native/macos-worker-cleanup.c"]) {
      writeFile(j(src, file), "changed");
      await expect(prune()).rejects.toThrow(/生成物.*重新构建/);
      record();
    }
    for (const file of ["peer.mjs", "standby-bootstrap.mjs", "macos-worker-cleanup"]) {
      for (const dir of [out, dist]) writeFile(j(dir, file), "old");
      await expect(prune()).rejects.toThrow(/生成物.*重新构建/);
      record();
    }
    await prune("linux");
    expect(fs.existsSync(j(dist, "macos-worker-cleanup"))).toBe(false);
    expect(fs.existsSync(j(dist, "peer.mjs"))).toBe(true);
    expect(fs.existsSync(j(dist, "standby-bootstrap.mjs"))).toBe(true);
  });

  it("retains the bundled Env peer and recovery executable, and checks deployment boundaries", async () => {
    const { src, pkg, out, stage, dist, record, prune } = fixture("env");
    for (const dir of [out, dist]) writeTree(dir, { "peer.mjs": "peer", "standby-bootstrap.mjs": "bootstrap", "macos-worker-cleanup": "helper" });
    record();
    await prune();
    expect(fs.readFileSync(j(dist, "peer.mjs"), "utf8")).toBe("peer");
    expect(fs.readFileSync(j(dist, "standby-bootstrap.mjs"), "utf8")).toBe("bootstrap");
    expect(fs.readFileSync(j(dist, "macos-worker-cleanup"), "utf8")).toBe("helper");
    await expect(pruneWorkspaceDist(stage, pkg, src, "env")).rejects.toThrow("清理范围");
    fs.renameSync(dist, j(stage, "old-dist"));
    fs.symlinkSync(out, dist, "junction");
    await expect(prune()).rejects.toThrow("编译产物目录无效");
    expect(fs.existsSync(j(out, "internal/removed.js"))).toBe(true);
  });
});
