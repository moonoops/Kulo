import { generateKeyPairSync, sign } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KULO_VERSION as version } from "@kulo/protocol";
import { readUpdateTrustFile, sealPeerTrust } from "../packages/desktop/scripts/payload.mjs";
import { buildPeer } from "../packages/env/scripts/build-peer.mjs";
import { standbyTrustBanner } from "../packages/env/scripts/generated-runtime.mjs";
import * as updates from "../packages/env/src/release-updater.js";
import { installStandbyRuntime } from "../packages/env/src/standby-install.js";
import { makeRuntimeTarball } from "./helpers/headless-runtime.js";
import { useTempDir, writeFile, writeJson } from "./helpers/temp-env.js";

const j = path.join;
const linux = updates.resolveHostUpdateTarget({ mode: "headless-runtime", platform: "linux" });
const feedUrl = "https://updates.example/latest.json";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const trust = { keys: { example: publicKey.export({ type: "spki", format: "pem" }) }, feedUrls: [feedUrl] };
const target = `linux-${process.arch}-runtime`;
const artifact = {
  name: `Kulo-Runtime-${version}-linux-${process.arch}.tar.gz`, target, platform: "linux", arch: process.arch,
  kind: "headless-runtime", size: 1, sha256: "a".repeat(64),
};

function setup() {
  const root = useTempDir("kulo-standby-runtime-"), installRoot = j(root, "runtime");
  const ctrl = new AbortController();
  const onPhase = vi.fn();
  vi.spyOn(updates, "resolveHostUpdateTarget").mockReturnValue(linux);
  vi.stubGlobal("KULO_STANDBY_TRUST", trust);
  const run = (expectedArchiveSha256 = artifact.sha256) =>
    installStandbyRuntime({ version, installRoot, signal: ctrl.signal, onPhase, expectedArchiveSha256 });
  return { root, installRoot, run, ctrl, onPhase };
}

function serve(changes: Record<string, unknown> = {}, bytes = Buffer.from("x"), invalidSignature = false) {
  const body = JSON.stringify({
    formatVersion: 1, version, tag: "v" + version, publishedAt: "2026-12-30T01:00:00Z", artifacts: [artifact], ...changes,
  });
  const signature = sign(null, Buffer.from(invalidSignature ? body + "!" : body), privateKey).toString("base64");
  const request = vi.fn(async (url: string) => {
    if (url === feedUrl) return new Response(body);
    if (url === feedUrl + ".sig") return new Response(signature);
    if (url === `https://updates.example/releases/v${version}/${artifact.name}`) return new Response(Uint8Array.from(bytes));
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", request);
  return request;
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("standby bootstrap", () => {
  it("seals both staged bundles with validated publisher pins without changing hardlinked inputs", async () => {
    const root = useTempDir("kulo-trust-"), stage = j(root, "app"), env = j(stage, "node_modules/@kulo/env");
    writeJson(j(stage, "package.json"), { name: "@kulo/desktop" });
    writeJson(j(env, "package.json"), { name: "@kulo/env", main: "./dist/index.js" });
    writeFile(j(env, "dist/index.js"), "");
    const source = j(root, "build");
    await buildPeer({ outfile: j(source, "peer.mjs"), updateTrustFile: "" });
    const files = ["peer.mjs", "standby-bootstrap.mjs"].map(name => j(env, "dist", name));
    for (const file of files) fs.linkSync(j(source, path.basename(file)), file);
    const config = j(root, "trust.json");
    writeJson(config, { ...trust, formatVersion: 1, feedUrl, macTeamId: "SAMPLETEAM" });
    await sealPeerTrust(stage, await readUpdateTrustFile(config));
    for (const file of files) {
      const code = fs.readFileSync(file, "utf8");
      expect(code.startsWith(standbyTrustBanner(trust) + "\n")).toBe(true);
      expect(code).not.toContain("SAMPLETEAM");
      expect(fs.readFileSync(j(source, path.basename(file)), "utf8").startsWith(standbyTrustBanner(null) + "\n")).toBe(true);
    }
    // Exercise the actual ESM bundle with no package dependencies or real device config.
    const home = useTempDir("kulo-standby-ipc-"), script = j(home, "bootstrap.mjs");
    fs.copyFileSync(files[1]!, script);
    const child = fork(script, [], {
      cwd: home, env: { HOME: home, USERPROFILE: home }, execArgv: [], silent: true, timeout: 10_000,
    });
    const replies: unknown[] = [];
    child.on("message", msg => replies.push(msg));
    child.send({ version, operationId: "op", deviceId: "device", hubId: "hub", control: "control",
      tunnel: "http://127.0.0.1:1", artifactSha256: artifact.sha256 });
    expect(await once(child, "exit")).toEqual([1, null]);
    expect(replies).toEqual(["accepted"]);
    expect(fs.readdirSync(home)).toEqual(["bootstrap.mjs"]);
    fs.writeFileSync(files[0]!, "export const ok = true;");
    await expect(sealPeerTrust(stage, trust)).rejects.toThrow("重新构建");
  });

  it("installs a signed real tarball to an isolated directory after verifying the publisher and launch files", async () => {
    const { root, installRoot, onPhase, run } = setup();
    const { expectedArchive, archivePath } = await makeRuntimeTarball(version);
    const request = serve({ artifacts: [{ ...artifact, ...expectedArchive }] }, fs.readFileSync(archivePath));
    const installed = await run(expectedArchive.sha256);
    expect(installed).toEqual({ executable: j(installRoot, "current/bin/kulo-host"), artifactSha256: expectedArchive.sha256 });
    expect(fs.realpathSync(installed.executable)).toBe(j(fs.realpathSync(installRoot), "releases/v" + version, "bin/kulo-host"));
    expect(fs.readdirSync(root)).toEqual(["runtime"]);
    expect(onPhase.mock.calls).toEqual([["downloading"], ["verifying"]]);
    expect(request).toHaveBeenCalledTimes(3);
    await expect(run()).rejects.toThrow("已保留原有配置");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("refuses missing pins, mismatched local/Hub versions and occupied directories before the first request", async () => {
    const { run, ctrl, onPhase, installRoot } = setup();
    const request = serve();
    await expect(installStandbyRuntime({
      version: "0.0.1", signal: ctrl.signal, onPhase, installRoot, expectedArchiveSha256: artifact.sha256,
    })).rejects.toThrow("版本不一致");
    writeFile(j(installRoot, "peer/connection.json"), "existing");
    await expect(run()).rejects.toThrow("已保留原有配置");
    expect(fs.readFileSync(j(installRoot, "peer/connection.json"), "utf8")).toEqual("existing");
    vi.stubGlobal("KULO_STANDBY_TRUST", null);
    await expect(run()).rejects.toThrow("未配置可信发布源");
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects a bad signature, non-stable feed and mismatched target before any archive request", async () => {
    const { run } = setup();
    const invalid = serve({}, Buffer.from("x"), true);
    await expect(run()).rejects.toThrow("签名");
    expect(invalid).toHaveBeenCalledTimes(2);
    const mismatched = serve();
    await expect(run("b".repeat(64))).rejects.toThrow("与正式发布源不一致");
    expect(mismatched).toHaveBeenCalledTimes(2);
    for (const changes of [
      { channel: "canary" }, { tag: "testing" }, { version: "0.2.3-rc.1", tag: "v0.2.3-rc.1" },
      { version: "7.0.1", tag: "v7.0.1" }, ...[
        { target: "darwin-arm64-app-zip" }, { kind: "deb" }, { platform: "darwin" },
        { arch: process.arch === "x64" ? "arm64" : "x64" }, { name: "other.tar.gz" },
      ].map(change => ({ artifacts: [{ ...artifact, ...change }] })),
    ]) {
      const request = serve(changes);
      await expect(run()).rejects.toThrow(/稳定版本|主机版本一致|匹配的备用主机运行包/);
      expect(request).toHaveBeenCalledTimes(2);
    }
  });

  it("rejects bad size, digest, stale inner release identity and cancellation without publishing partial files", async () => {
    const { root, run, ctrl, onPhase } = setup();
    serve();
    await expect(run()).rejects.toThrow("SHA-256");
    serve({}, Buffer.from("xx"));
    await expect(run()).rejects.toThrow("大小");
    const { expectedArchive, archivePath } = await makeRuntimeTarball("0.0.1");
    serve({ artifacts: [{ ...artifact, ...expectedArchive }] }, fs.readFileSync(archivePath));
    await expect(run(expectedArchive.sha256)).rejects.toThrow("版本不一致");
    expect(fs.readdirSync(root)).toEqual([]);
    onPhase.mockImplementation((phase) => { if (phase === "verifying") ctrl.abort(); });
    await expect(run(expectedArchive.sha256)).rejects.toMatchObject({ name: "AbortError" });
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
