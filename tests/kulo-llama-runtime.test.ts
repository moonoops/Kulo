import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { preserveLlamaRuntime } from "../packages/desktop/scripts/payload.mjs";
import { useTempDir, writeFile, writeJson } from "./helpers/temp-env.js";

const target = "darwin-arm64";
const stamp = { target, tag: "b100", sha256: "a".repeat(64) };

function fixture() {
  const workspaceRoot = useTempDir("kulo-llama-workspace-");
  const native = path.join(workspaceRoot, "packages/hub/native");
  writeJson(path.join(native, "llama-manifest.json"), {
    formatVersion: 1, tag: stamp.tag, targets: { [target]: { sha256: stamp.sha256, executable: "llama-server" } },
  });
  const makePayload = () => {
    const dir = useTempDir("kulo-llama-payload-");
    const hub = path.join(dir, "node_modules/@kulo/hub");
    writeJson(path.join(hub, "package.json"), { name: "@kulo/hub", main: "dist/index.js" });
    writeFile(path.join(hub, "dist/index.js"), "export {};\n");
    return { dir, runtime: path.join(hub, "native", "llama-" + target) };
  };
  const opts = { workspaceRoot, arch: "arm64", platform: "darwin", autoProvision: false, required: true };
  return { opts, source: path.join(native, "llama-" + target), stage: makePayload(), makePayload };
}

function runtime(dir: string, text: string, metadata?: typeof stamp) {
  writeFile(path.join(dir, "llama-server"), text, 0o755);
  if (metadata) writeJson(path.join(dir, ".manifest.json"), metadata);
}

describe("pinned llama.cpp in desktop payloads", () => {
  it("replaces an older deployed runtime without retaining stale shared libraries", async () => {
    const { source, stage, opts } = fixture();
    runtime(stage.runtime, "outdated", { ...stamp, tag: "b99" });
    writeFile(path.join(stage.runtime, "libobsolete.dylib"), "old");
    runtime(source, "pinned", stamp);
    expect(await preserveLlamaRuntime(stage.dir, opts)).toBe(stage.runtime);
    expect(fs.readFileSync(path.join(stage.runtime, "llama-server"), "utf8")).toBe("pinned");
    expect(fs.existsSync(path.join(stage.runtime, "libobsolete.dylib"))).toBe(false);
  });

  it("skips mismatched workspace builds and uses only a matching base payload", async () => {
    const { source, stage, makePayload, opts } = fixture();
    runtime(source, "wrong archive", { ...stamp, sha256: "b".repeat(64) });
    const base = makePayload();
    runtime(base.runtime, "pinned", stamp);
    await preserveLlamaRuntime(stage.dir, { ...opts, basePayloadRoot: base.dir });
    expect(fs.readFileSync(path.join(stage.runtime, "llama-server"), "utf8")).toBe("pinned");
  });

  it("cannot pass an unversioned or foreign runtime as the pinned build", async () => {
    const { source, stage, opts } = fixture();
    runtime(source, "unknown");
    runtime(stage.runtime, "wrong platform", { ...stamp, target: "linux-arm64" });
    await expect(preserveLlamaRuntime(stage.dir, opts)).rejects.toThrow("发布包缺少必需的内置 GPU 推理引擎");
    expect(await preserveLlamaRuntime(stage.dir, { ...opts, required: false })).toBeUndefined();
    expect(fs.existsSync(stage.runtime)).toBe(false);
  });
});
