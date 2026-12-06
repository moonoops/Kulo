import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWindowsSandboxPolicy, ensureHostRuntimeToken, hasWorkerBasicOrFullIsolation,
  hasWorkerStrictNetworkIsolation, HUB_STATE_LOCK_FILES, KULO_RUNTIME_INSTANCE_FILES,
  preserveWindowsCoreEnv, quoteWindowsCmdArg, readExistingHostRuntimeToken, readHostRuntimePort,
  removeReadonlyTreeSync, renderPeerInstaller, resolveCrossPlatformSpawn, resolveDefaultHostDataDir,
  resolveKuloHostLayout, resolveSystemTarExecutable, saveHostRuntimePort,
} from "@kulo/env";
import {
  createReleaseManifest, readReleaseIdentity, readReleaseManifest, verifyRelease, writeReleaseManifest,
} from "@kulo/recovery";
import { supervisedCommand } from "../packages/env/src/worker-supervisor.js";
import { LinuxConnectionKeyStore } from "../packages/hub/src/linux-keystore.js";
import { hasWorkerIsolation } from "../packages/hub/src/env-routing-policy.js";
import { tryAttachExternalHostRuntime } from "../packages/desktop/src/attach-runtime.js";
import {
  resolveDesktopAppIdentity, resolveDesktopTrayIconChoice, resolvePackagedNodePath,
  resolvePackagedRescuePath, resolveWindowIconPath,
} from "../packages/desktop/src/desktop-config.js";
import {
  assertClosedLinks, finalizePackagedRelease, materializeWindowsNodeModules, parseCodeSigningIdentities,
  prepareAgentClis, prepareMacAgentClis, prepareRecoveryRuntime, preserveConnectorBroker,
  renderLinuxCliWrapper, renderLinuxRuntimeHostWrapper, repairDeployedSelfLink, resolveDesktopChannel,
  resolveMacSignIdentity, signMacAppBundle, verifyRecoveryCleanupRuntime, withPreservedWorkspaceState,
} from "../packages/desktop/scripts/package.mjs";
import {
  patchMacAppBundleUuids, patchMachOUuidBuffer, patchMachOUuidFile, readMachOUuidsFromBuffer,
} from "../packages/desktop/scripts/macho-uuid.mjs";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { useTempDir } from "./helpers/temp-env.js";

const execFileAsync = promisify(execFile);
const j = path.join;
const urlPath = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const desktopRoot = urlPath("../packages/desktop/").replace(/\/$/, "");
const assetsDir = urlPath("../packages/desktop/assets");
const nativeIt = process.platform === "darwin" ? it : it.skip;
afterEach(() => vi.restoreAllMocks());

const td = (auto = true) => useTempDir("kulo-pkg-", { autoCleanup: auto });
const md = (p: string) => fs.mkdirSync(p, { recursive: true });
const rf = (p: string) => fs.readFileSync(p, "utf8");
const rj = (p: string) => JSON.parse(rf(p));
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const wf = (p: string, data: string | Buffer, mode?: number) => {
  md(path.dirname(p));
  fs.writeFileSync(p, data);
  if (mode !== undefined) fs.chmodSync(p, mode);
};
const wj = (p: string, v: unknown) => wf(p, JSON.stringify(v));
const relink = (target: string, out: string, type?: fs.symlink.Type) => {
  fs.renameSync(target, out);
  fs.symlinkSync(out, target, type);
};

function makeThinMachO(cpu: number, uuidHex: string): Buffer {
  const buf = Buffer.alloc(64);
  const words: Array<[number, number]> = [[0, 0xfeedfacf], [4, cpu], [16, 1], [20, 24], [32, 0x1b], [36, 24]];
  for (const [off, val] of words) buf.writeUInt32LE(val, off);
  Buffer.from(uuidHex, "hex").copy(buf, 40);
  return buf;
}

function makeFatMachO(is64: boolean, slices: Array<[number, Buffer]>): Buffer {
  const hdr = is64 ? 96 : 64;
  const buf = Buffer.alloc(hdr + slices.reduce((s, [, b]) => s + b.length, 0));
  buf.writeUInt32BE(is64 ? 0xcafebabf : 0xcafebabe, 0);
  buf.writeUInt32BE(slices.length, 4);
  let off = hdr;
  slices.forEach(([cpu, data], i) => {
    const pos = 8 + i * (is64 ? 32 : 20);
    buf.writeUInt32BE(cpu, pos);
    if (is64) {
      buf.writeBigUInt64BE(BigInt(off), pos + 8);
      buf.writeBigUInt64BE(BigInt(data.length), pos + 16);
    } else {
      buf.writeUInt32BE(off, pos + 8);
      buf.writeUInt32BE(data.length, pos + 12);
    }
    data.copy(buf, off);
    off += data.length;
  });
  return buf;
}

describe("packaged release identity, recovery runtime, links, broker, and CLI drivers", () => {
  it("finalizes packaged release identity after mutations and syncs bundle.json", async () => {
    const root = td();
    const app = j(root, "Kulo Dev.app/Contents/Resources/app");
    const runtime = j(root, "Kulo Dev.app/Contents/Resources/runtime");
    const rec = j(app, "node_modules/@kulo/recovery");
    fs.cpSync(urlPath("../packages/recovery/dist"), j(rec, "dist"), { recursive: true });
    wj(j(rec, "package.json"), { name: "@kulo/recovery", type: "module", main: "dist/index.js" });
    const pkgFile = j(app, "package.json");
    const pkg = { name: "@kulo/desktop", version: "0.1.0", type: "module", main: "dist/main.js" };
    wj(pkgFile, { ...pkg, private: true, scripts: { build: "tsc" } });
    wf(j(app, "dist/runtime.js"), "export {};\n");
    wf(j(app, "web/dist/index.html"), "<html></html>");
    const opts = {
      version: "0.1.0", kind: "custom" as const, sourceTreeHash: "a".repeat(64),
      shellVersion: "0.1.0", checks: ["closed-dependencies"],
    };
    const before = await createReleaseManifest(app, opts);
    writeReleaseManifest(app, before);
    const bundle = { appId: "io.kulo.desktop.dev", appVersion: "0.1.0", sourceTreeHash: opts.sourceTreeHash, releaseId: before.id };
    wj(j(runtime, "bundle.json"), bundle);
    wj(pkgFile, pkg);
    await expect(verifyRelease(app, before, { full: true })).rejects.toThrow("版本文件");
    const fin = await finalizePackagedRelease(app, runtime, opts);
    const full = readReleaseManifest(app);
    expect(fin.id).not.toBe(before.id);
    expect([full.id, readReleaseIdentity(app).id]).toEqual([fin.id, fin.id]);
    expect(rj(j(runtime, "bundle.json"))).toEqual({ ...bundle, releaseId: fin.id });
    expect(full.files.find((e) => e.path === "package.json")?.sha256).toBe(sha256(fs.readFileSync(pkgFile)));
    expect([perm(j(app, "kulo-release.json")), perm(j(app, "kulo-release.identity.json"))]).toEqual([0o644, 0o644]);
    await expect(verifyRelease(app, full, { full: true })).resolves.toBeUndefined();
    fs.appendFileSync(pkgFile, "\n");
    await expect(verifyRelease(app, full, { full: true })).rejects.toThrow("版本文件");
  });

  nativeIt("prepares and verifies recovery cleanup runtime and rejects tampering/links", async () => {
    const helperSrc = urlPath("../packages/env/dist/macos-worker-cleanup");
    const mkRt = () => {
      const root = td();
      const [app, runtime] = [j(root, "app"), j(root, "runtime")];
      wf(j(app, "package.json"), '{"name":"fixture","type":"module"}');
      for (const n of ["recovery", "env"]) {
        const d = j(app, `node_modules/@kulo/${n}`);
        wj(j(d, "package.json"), { name: `@kulo/${n}`, type: "module", main: "dist/index.js" });
        wf(j(d, "dist/index.js"), 'throw new Error("no import");');
      }
      wf(j(app, "node_modules/@kulo/recovery/dist/bin.js"), 'throw new Error("no cli");');
      wf(j(runtime, "node"), "existing-node-runtime");
      const bin = j(app, "node_modules/@kulo/env/dist/macos-worker-cleanup");
      fs.copyFileSync(helperSrc, bin);
      return { root, app, runtime, bin, recDir: j(runtime, "recovery") };
    };
    const f = mkRt();
    await prepareRecoveryRuntime(f.app, f.runtime);
    const bin = j(f.recDir, "macos-worker-cleanup");
    const metaFile = j(f.recDir, "kulo-cleanup-runtime.json");
    const meta = rj(metaFile);
    expect(meta).toEqual({ formatVersion: 1, file: "macos-worker-cleanup", sha256: sha256(fs.readFileSync(bin)) });
    expect([perm(bin), rf(j(f.runtime, "node"))]).toEqual([0o500, "existing-node-runtime"]);
    fs.rmSync(j(f.app, "node_modules"), { recursive: true });
    await expect(verifyRecoveryCleanupRuntime(f.recDir)).resolves.toBeUndefined();
    fs.chmodSync(bin, 0o700);
    fs.appendFileSync(bin, Buffer.from([0]));
    fs.chmodSync(bin, 0o500);
    await expect(verifyRecoveryCleanupRuntime(f.recDir)).rejects.toThrow("摘要");
    fs.chmodSync(metaFile, 0o600);
    wj(metaFile, { ...meta, file: "../macos-worker-cleanup" });
    await expect(verifyRecoveryCleanupRuntime(f.recDir)).rejects.toThrow("清单无效");
    const missing = mkRt();
    fs.rmSync(missing.bin);
    await expect(prepareRecoveryRuntime(missing.app, missing.runtime)).rejects.toMatchObject({ code: "ENOENT" });
    const linked = mkRt();
    relink(linked.bin, j(linked.root, "outside"));
    await expect(prepareRecoveryRuntime(linked.app, linked.runtime)).rejects.toThrow("稳定包内的普通文件");
  });

  it("preserves connector broker precedence, symlink safety, and SHA-256 verification", async () => {
    const ext = process.platform === "win32" ? ".exe" : "";
    const file = `kulo-connector-${process.platform}-${process.arch}${ext}`;
    const brokerFx = () => {
      const root = td();
      const [source, base, payload] = [j(root, "source"), j(root, "base"), j(root, "payload")];
      const sourceNative = j(source, "packages/hub/native");
      md(sourceNative);
      for (const dir of [base, payload]) {
        const hub = j(dir, "node_modules/@kulo/hub");
        md(j(hub, "native"));
        wf(j(dir, "package.json"), '{"name":"b","type":"module"}');
        wj(j(hub, "package.json"), { name: "@kulo/hub", type: "module", main: "dist/index.js" });
        wf(j(hub, "dist/index.js"), 'throw new Error("no hub");');
      }
      const baseNative = j(base, "node_modules/@kulo/hub/native");
      const payloadNative = j(payload, "node_modules/@kulo/hub/native");
      const wr = (d: string, t: string, m = 0o751, n = file) => wf(j(d, n), t, m);
      return {
        root, source, payload, sourceNative, baseNative, payloadNative, wr,
        out: j(payloadNative, file), opts: { workspaceRoot: source, basePayloadRoot: base },
      };
    };
    const f1 = brokerFx();
    f1.wr(f1.baseNative, "trusted-base");
    wf(j(f1.payloadNative, "kulo-native-applications"), "new-native");
    wf(j(f1.baseNative, "kulo-native-applications"), "old-native");
    wf(j(f1.baseNative, "unrelated-native"), "ignored");
    await preserveConnectorBroker(f1.payload, f1.opts);
    expect([rf(f1.out), perm(f1.out)]).toEqual(["trusted-base", 0o751]);
    expect(fs.readdirSync(f1.payloadNative).sort()).toEqual([file, "kulo-native-applications"].sort());
    const f2 = brokerFx();
    f2.wr(f2.sourceNative, "source-built", 0o750);
    f2.wr(f2.baseNative, "older-base");
    await preserveConnectorBroker(f2.payload, f2.opts);
    expect([rf(f2.out), perm(f2.out)]).toEqual(["source-built", 0o750]);
    f2.wr(f2.payloadNative, "deployed", 0o700);
    f2.wr(f2.sourceNative, "other-source");
    await preserveConnectorBroker(f2.payload, f2.opts);
    expect([rf(f2.out), perm(f2.out)]).toEqual(["deployed", 0o700]);
    const fOpt = brokerFx();
    await preserveConnectorBroker(fOpt.payload, { workspaceRoot: fOpt.source });
    await preserveConnectorBroker(fOpt.payload, fOpt.opts);
    expect(fs.readdirSync(fOpt.payloadNative)).toEqual([]);
    for (const loc of ["sourceNative", "baseNative", "payloadNative"] as const) {
      const f = brokerFx();
      const out = j(f.root, "out");
      wf(out, "outside", 0o751);
      fs.symlinkSync(out, j(f[loc], file));
      await expect(preserveConnectorBroker(f.payload, f.opts)).rejects.toThrow("可执行的普通文件");
      expect(rf(out)).toBe("outside");
    }
    for (const [up, msg] of [[false, "普通目录"], [true, "制品外部"]] as const) {
      const f = brokerFx();
      f.wr(f.baseNative, "out");
      relink(up ? path.dirname(f.baseNative) : f.baseNative, j(f.root, "esc"), "dir");
      await expect(preserveConnectorBroker(f.payload, f.opts)).rejects.toThrow(msg);
    }
    const fStr = brokerFx();
    const lin = { workspaceRoot: fStr.source, platform: "linux", arch: "x64", required: true };
    await expect(preserveConnectorBroker(fStr.payload, lin)).rejects.toThrow("缺少必需的手机连接模块");
    const bytes = Buffer.from("fake-linux-broker");
    fStr.wr(fStr.sourceNative, bytes.toString(), 0o755, "kulo-connector-linux-x64");
    const man = j(fStr.root, "manifest.json");
    const sOpts = { ...lin, verifyManifest: true, connectorManifestPath: man };
    const setSha = (h: string) => wj(man, {
      formatVersion: 1, binaries: { "linux-x64": { filename: "kulo-connector-linux-x64", sha256: h } },
    });
    setSha("0".repeat(64));
    await expect(preserveConnectorBroker(fStr.payload, sOpts)).rejects.toThrow("SHA-256 校验失败");
    setSha(sha256(bytes));
    await expect(preserveConnectorBroker(fStr.payload, sOpts)).resolves.toBeUndefined();
  });

  it("prepares agent CLIs, repairs links, materializes Windows deps, and preserves cache", async () => {
    const req = createRequire(import.meta.url);
    const nativeJs = j(
      path.dirname(req.resolve("agent-browser/package.json", { paths: [urlPath("../packages/env")] })),
      "scripts/native.js",
    );
    const mkCli = (plat: "darwin" | "linux", arch: string) => {
      const root = td();
      wf(j(root, "package.json"), '{"name":"env-fixture"}');
      const [br, dk] = [j(root, "node_modules/agent-browser"), j(root, "node_modules/agent-desktop")];
      wj(j(br, "package.json"), { name: "agent-browser", type: "module", bin: { "agent-browser": "bin/agent-browser.js" } });
      wf(j(br, "bin/agent-browser.js"), "launcher");
      if (plat === "darwin") {
        md(j(br, "scripts"));
        fs.copyFileSync(nativeJs, j(br, "scripts/native.js"));
      } else {
        wf(j(br, "scripts/native.js"), [
          'export const nativeTarget = (p, a) => p + "-" + a',
          'export const findNativeBinary = (d, t) => d + "/../@agent-browser/cli-" + t + "/bin/agent-browser"',
        ].join("\n"));
      }
      wf(j(root, `node_modules/@agent-browser/cli-${plat}-${arch}/bin/agent-browser`), "browser-native");
      wj(j(dk, "package.json"), { name: "agent-desktop", bin: { "agent-desktop": "bin/agent-desktop" } });
      wf(j(dk, `bin/agent-desktop-${plat}-${arch}`), "desktop-native");
      const hName = plat === "darwin"
        ? `bin/agent-desktop-macos-helper-darwin-${arch}`
        : `bin/agent-desktop-linux-clipboard-owner-linux-${arch}`;
      const helper = j(dk, hName);
      wf(helper, "helper-bin");
      return { root, br, dk, helper };
    };
    const mac = mkCli("darwin", process.arch);
    await prepareMacAgentClis(mac.root);
    for (const [name, dir] of [["agent-browser", mac.br], ["agent-desktop", mac.dk]] as const) {
      const bin = rj(j(dir, "package.json")).bin[name];
      expect(bin).toBe(`./bin/${name}-darwin-${process.arch}`);
      expect(perm(path.resolve(dir, bin)) & 0o111).toBe(0o111);
    }
    expect(rf(j(mac.dk, "bin/agent-desktop-macos-helper"))).toBe("helper-bin");
    await expect(assertClosedLinks(mac.root)).resolves.toBeUndefined();
    const macBad = mkCli("darwin", process.arch);
    fs.rmSync(macBad.helper);
    await expect(prepareMacAgentClis(macBad.root)).rejects.toMatchObject({ code: "ENOENT" });
    const lin = mkCli("linux", "x64");
    await prepareAgentClis(lin.root, { platform: "linux", arch: "x64" });
    expect(rf(j(lin.dk, "bin/agent-desktop-linux-clipboard-owner"))).toBe("helper-bin");
    expect(rj(j(lin.dk, "package.json")).bin["agent-desktop"]).toBe("./bin/agent-desktop-linux-x64");
    const selfRel = "node_modules/.pnpm/node_modules/@kulo/desktop";
    const [stage, other, badStage] = [td(), td(), td()];
    const self = j(stage, selfRel);
    md(path.dirname(self));
    fs.symlinkSync(path.relative(path.dirname(self), desktopRoot), self, "dir");
    await repairDeployedSelfLink(stage);
    expect(fs.realpathSync(self)).toBe(fs.realpathSync(stage));
    await expect(assertClosedLinks(stage)).resolves.toBeUndefined();
    await expect(repairDeployedSelfLink(stage)).resolves.toBeUndefined();
    md(path.dirname(j(badStage, selfRel)));
    fs.symlinkSync(other, j(badStage, selfRel), "dir");
    await expect(repairDeployedSelfLink(badStage)).rejects.toThrow("未知位置");
    fs.symlinkSync("missing", j(stage, "broken"));
    await expect(assertClosedLinks(stage)).rejects.toMatchObject({ code: "ENOENT" });
    fs.rmSync(j(stage, "broken"));
    fs.symlinkSync(other, j(stage, "ext"), "dir");
    await expect(assertClosedLinks(stage)).rejects.toThrow("指向包外");
    const win = td();
    wf(j(win, "node_modules/.pnpm/demo@1.0.0/node_modules/demo/index.js"), "export const ok = 1;\n");
    md(path.dirname(j(win, selfRel)));
    fs.symlinkSync(win, j(win, selfRel), "dir");
    fs.symlinkSync(".pnpm/demo@1.0.0/node_modules/demo", j(win, "node_modules/demo"), "dir");
    await materializeWindowsNodeModules(win, win);
    expect(fs.existsSync(j(win, selfRel))).toBe(false);
    const stat = fs.lstatSync(j(win, "node_modules/demo"));
    expect(stat.isDirectory() && !stat.isSymbolicLink()).toBe(true);
    expect(rf(j(win, "node_modules/demo/index.js"))).toContain("ok = 1");
    const mkWs = () => {
      const root = td();
      wf(j(root, "package.json"), '{"name":"ws"}');
      wf(j(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      wf(j(root, "pnpm-workspace.yaml"), "packages: []\n");
      wf(j(root, "node_modules/.modules.yaml"), "included: dev\n");
      const cache = j(root, "node_modules/.pnpm-workspace-state-v1.json");
      const st = {
        projects: { [root]: { name: "ws", version: "1" } },
        settings: { dev: true, production: false, nodeLinker: "isolated" },
        filteredInstall: false, lastValidatedTimestamp: 1,
      };
      const orig = `${JSON.stringify(st, null, 2)}\n`;
      wf(cache, orig);
      return { root, cache, st, orig };
    };
    const w1 = mkWs();
    expect(await withPreservedWorkspaceState(w1.root, async () => {
      wj(w1.cache, { ...w1.st, settings: { dev: false, production: true, nodeLinker: "hoisted" } });
      return "deployed";
    })).toBe("deployed");
    expect(rf(w1.cache)).toBe(w1.orig);
    await expect(withPreservedWorkspaceState(w1.root, async () => {
      wj(w1.cache, { ...w1.st, settings: { ...w1.st.settings, production: true } });
      throw new Error("deploy failed");
    })).rejects.toThrow("deploy failed");
    expect(rf(w1.cache)).toBe(w1.orig);
    for (const mutate of [
      (w: ReturnType<typeof mkWs>) => {
        wj(w.cache, { ...w.st, settings: { ...w.st.settings, production: true } });
        wf(j(w.root, "pnpm-workspace.yaml"), "packages: [packages/*]\n");
      },
      (w: ReturnType<typeof mkWs>) => wj(w.cache, { ...w.st, projects: {}, settings: { ...w.st.settings, production: true } }),
    ]) {
      const w = mkWs();
      await expect(withPreservedWorkspaceState(w.root, async () => mutate(w))).rejects.toThrow("工作区依赖或配置发生变化");
      expect(rf(w.cache)).not.toBe(w.orig);
    }
  });
});

describe("macOS signing, channels, Mach-O UUIDs, and packaging scripts", () => {
  it("parses/prioritizes signing identities, enforces fallbacks, and resolves channels", async () => {
    const idLine = (i: number, ch: string, label: string, extra = "") => `  ${i}) ${ch.repeat(40)} "${label}"${extra}`;
    const appleName = "Apple Development: Example Dev (TEAM123456)";
    const devIdName = "Developer ID Application: Example Corp (TEAM123456)";
    const ids = [
      idLine(1, "1", "Revoked Dev", " (CSSMERR_TP_CERT_REVOKED)"),
      idLine(2, "2", appleName), idLine(3, "3", devIdName), idLine(4, "4", "Kulo Local Dev"),
      "     4 valid identities found",
    ].join("\n");
    expect(parseCodeSigningIdentities(ids)).toHaveLength(3);
    const resId = (signIdentity: string, list?: string) =>
      resolveMacSignIdentity({ signIdentity, ...(list !== undefined ? { listIdentities: async () => list } : {}) });
    const noKulo = ids.split("\n").filter((l) => !l.includes("Kulo")).join("\n");
    const onlyDev = idLine(1, "2", appleName);
    const idCases: Array<[string, string | undefined, Record<string, unknown>]> = [
      ["Custom Cert", undefined, { identity: "Custom Cert", source: "explicit", useTimestamp: false }],
      ["adhoc", undefined, { identity: "-", source: "explicit-adhoc" }],
      ["", ids, { identity: "4".repeat(40), source: "auto", useTimestamp: false }],
      ["", noKulo, { identity: "3".repeat(40), source: "auto", useTimestamp: true }],
      ["", onlyDev, { identity: "2".repeat(40), source: "auto", useTimestamp: false }],
      ["", "0 valid identities found", { identity: "-", source: "fallback-adhoc" }],
    ];
    for (const [sig, list, exp] of idCases) await expect(resId(sig, list)).resolves.toMatchObject(exp);
    await expect(resId("--bad")).rejects.toThrow("无效");
    const mkRun = () => {
      const calls: string[][] = [];
      const run = vi.fn(async (_f: string, a: string[]) => {
        calls.push(a);
        return { stdout: "", stderr: "" };
      });
      return { calls, run };
    };
    const r1 = mkRun();
    await signMacAppBundle("/tmp/Kulo Dev.app", { signIdentity: "", listIdentities: async () => onlyDev, run: r1.run });
    expect(r1.calls[0]).toEqual([
      "--force", "--deep", "--sign", "2".repeat(40), "--preserve-metadata=entitlements", "--timestamp=none", "/tmp/Kulo Dev.app",
    ]);
    const locked = vi.fn(async (_f: string, a: string[]) => {
      if (a[3] !== "-") throw new Error("errSecInteractionNotAllowed");
      return { stdout: "", stderr: "" };
    });
    const devLine = idLine(1, "1", devIdName);
    expect(await signMacAppBundle("/tmp/Kulo Dev.app", { signIdentity: "", listIdentities: async () => onlyDev, run: locked }))
      .toMatchObject({ identity: "-", source: "fallback-adhoc" });
    await expect(signMacAppBundle("/tmp/Kulo Dev.app", { signIdentity: devIdName, run: locked })).rejects.toThrow("errSecInteractionNotAllowed");
    await expect(signMacAppBundle("/tmp/Kulo Dev.app", { signIdentity: "", listIdentities: async () => devLine, run: locked }))
      .rejects.toThrow("禁止静默降级");
    const r2 = mkRun();
    await signMacAppBundle("/tmp/Kulo.app", { signIdentity: "adhoc", appId: "io.kulo.desktop", run: r2.run });
    expect(r2.calls[0]).toEqual([
      "--force", "--deep", "--sign", "-", "--preserve-metadata=entitlements", "--identifier", "io.kulo.desktop", "/tmp/Kulo.app",
    ]);
    expect(resolveDesktopChannel({})).toEqual({ channel: "dev", appName: "Kulo Dev", appId: "io.kulo.desktop.dev" });
    expect(resolveDesktopChannel({ channel: "release" })).toEqual({ channel: "release", appName: "Kulo", appId: "io.kulo.desktop" });
    expect(() => resolveDesktopChannel({ channel: "beta" })).toThrow("无效的桌面发布通道");
    const dir = td();
    for (const [kuloChannel, productName, bundleId, sessionPartition] of [
      ["dev", "Kulo Dev", "io.kulo.desktop.dev", "persist:kulo-dev"],
      ["release", "Kulo", "io.kulo.desktop", "persist:kulo"],
    ] as const) {
      const p = j(dir, `${kuloChannel}.json`);
      wj(p, { productName, kuloChannel });
      expect(resolveDesktopAppIdentity(p)).toEqual({ channel: kuloChannel, appName: productName, bundleId, sessionPartition });
    }
  });

  it("rewrites Thin/Fat32/Fat64 Mach-O UUIDs and audits scripts/NSIS/release.yml", async () => {
    const arm64 = makeThinMachO(0x0100000c, "4c4c448455553144a1042ea30dd34d47");
    const x64 = makeThinMachO(0x01000007, "4c4c448455553144a1042ea30dd34d47");
    const devA = patchMachOUuidBuffer(arm64, { appId: "io.kulo.desktop.dev", role: "main" });
    const devB = patchMachOUuidBuffer(arm64, { appId: "io.kulo.desktop.dev", role: "main" });
    const rel = patchMachOUuidBuffer(arm64, { appId: "io.kulo.desktop", role: "main" });
    const helper = patchMachOUuidBuffer(arm64, { appId: "io.kulo.desktop.dev", role: "helper" });
    expect(devA.buffer.equals(devB.buffer)).toBe(true);
    const devUuid = devA.slices[0]!.patchedUuid;
    expect(devUuid).not.toBe("4C4C4484-5555-3144-A104-2EA30DD34D47");
    expect([rel.slices[0]!.patchedUuid, helper.slices[0]!.patchedUuid]).not.toContain(devUuid);
    expect(readMachOUuidsFromBuffer(devA.buffer)).toEqual([{ cpuType: 0x0100000c, uuid: devUuid }]);
    for (const [is64, appId] of [[false, "io.kulo.desktop.dev"], [true, "io.kulo.desktop"]] as const) {
      const p = patchMachOUuidBuffer(makeFatMachO(is64, [[0x0100000c, arm64], [0x01000007, x64]]), { appId, role: "main" });
      expect(p.slices).toHaveLength(2);
      expect(p.slices[0]!.patchedUuid).not.toBe(p.slices[1]!.patchedUuid);
      expect(readMachOUuidsFromBuffer(p.buffer).map((s) => s.uuid)).toEqual(p.slices.map((s) => s.patchedUuid));
    }
    const bundle = j(td(), "Kulo Dev.app");
    const launchers = [
      "Contents/MacOS/Kulo Dev",
      ...["", " (GPU)", " (Plugin)", " (Renderer)"].map(
        (s) => `Contents/Frameworks/Kulo Dev Helper${s}.app/Contents/MacOS/Kulo Dev Helper${s}`,
      ),
    ];
    for (const p of launchers) wf(j(bundle, p), arm64);
    const fw = j(bundle, "Contents/Frameworks/Electron Framework.framework/Electron Framework");
    const nodeBin = j(bundle, "Contents/Resources/runtime/node");
    wf(fw, arm64);
    wf(nodeBin, arm64);
    const patched = await patchMacAppBundleUuids(bundle, { appId: "io.kulo.desktop.dev", appName: "Kulo Dev" });
    expect(new Set(patched.map((p) => p.slices[0]!.patchedUuid)).size).toBe(5);
    expect(fs.readFileSync(fw).equals(arm64) && fs.readFileSync(nodeBin).equals(arm64)).toBe(true);
    const scriptsDir = path.resolve("packages/desktop/scripts");
    for (const entry of fs.readdirSync(scriptsDir).filter((f) => f.endsWith(".mjs"))) {
      for (const m of rf(j(scriptsDir, entry)).matchAll(/\bimport\(\s*([^)]+)\)/g)) {
        const arg = m[1]!.trim();
        if (!/^['"`]/.test(arg)) expect(arg, `${entry}: ${arg}`).toMatch(/^pathToFileURL\(/);
      }
    }
    const nsi = rf(urlPath("../packages/desktop/scripts/nsis/installer.nsi"));
    for (const s of ['!include "LogicLib.nsh"', "ManifestLongPathAware true", "ReserveFile /plugin nsExec.dll"]) {
      expect(nsi).toContain(s);
    }
    expect(nsi).not.toMatch(/\b(IfFileExists\b[^\n]*\s|Goto\s+)[+-]\d+/);
    const execCount = (nsi.match(/nsExec::ExecToLog/g) ?? []).length;
    expect(execCount).toBeGreaterThanOrEqual(2);
    expect((nsi.match(/\bPop \$0\b/g) ?? []).length).toBeGreaterThanOrEqual(execCount);
    expect(nsi.indexOf('SetOutPath "$INSTDIR"')).toBeLessThan(nsi.indexOf('File /r "${SOURCE_DIR}\\*.*"'));
    const wfYml = rf(urlPath("../.github/workflows/release.yml"));
    expect(wfYml).not.toMatch(/dist\/desktop\/\*?-Setup-\*\.exe[^\n]*\n\s*cp -f "\$f" dist\/release-upload\//);
    expect(wfYml).toContain("build-windows-preview:");
  });

  nativeIt("produces a codesign-verifiable macOS binary after LC_UUID rewrite", async () => {
    const copy = j(td(), "launcher");
    await fsp.copyFile("/bin/echo", copy);
    await fsp.chmod(copy, 0o755);
    const patched = await patchMachOUuidFile(copy, { appId: "io.kulo.desktop.dev", role: "main" });
    await execFileAsync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "io.kulo.desktop.dev.test", copy]);
    await execFileAsync("/usr/bin/codesign", ["--verify", "--strict", copy]);
    const { stdout: dump } = await execFileAsync("/usr/bin/dwarfdump", ["--uuid", copy]);
    for (const s of patched.slices) {
      expect(dump).toContain(s.patchedUuid);
      expect(dump).not.toContain(s.originalUuid);
    }
    expect((await execFileAsync(copy, ["kulo-uuid-ok"])).stdout.trim()).toBe("kulo-uuid-ok");
  });
});

describe("cross-platform host, Linux keystore, Windows sandbox, and desktop helpers", () => {
  it("supports LinuxConnectionKeyStore 3-tier fallback, legacy guard, and re-entrant lock", async () => {
    const ns = "a".repeat(64);
    const [ok, fail] = [{ status: 0, output: Buffer.alloc(0) }, { status: 1, output: Buffer.alloc(0) }];
    const mkBin = (name: string) => {
      const f = j(td(), name);
      wf(f, "#!/bin/sh\nexit 0\n", 0o755);
      return f;
    };
    const mkKs = (stateDir: string, over: Omit<ConstructorParameters<typeof LinuxConnectionKeyStore>[0], "stateDir"> = {}) =>
      new LinuxConnectionKeyStore({ stateDir, secretToolPaths: [], systemdCredsPaths: [], ...over });
    const secrets = new Map<string, string>();
    const s1 = mkKs(td(), {
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      secretToolPaths: [mkBin("secret-tool")],
      runProcess: async (_c, args, input) => {
        const key = args.at(-1)!;
        if (args[0] === "lookup") return secrets.has(key) ? { status: 0, output: Buffer.from(secrets.get(key)!) } : fail;
        if (args[0] === "store") {
          secrets.set(key, String(input ?? ""));
          return ok;
        }
        if (args[0] === "clear") {
          secrets.delete(key);
          return ok;
        }
        return fail;
      },
    });
    await expect(s1.checkAvailability()).resolves.toBeUndefined();
    const k1 = await s1.getOrCreateKey(ns, true);
    expect([k1.length, s1.readPinnedBackendForDiagnostics()]).toEqual([32, "secret-service"]);
    expect((await s1.getOrCreateKey(ns, false)).equals(k1)).toBe(true);
    const calls: string[][] = [];
    const s2 = mkKs(td(), {
      systemdCredsPaths: [mkBin("systemd-creds")],
      runProcess: async (_c, args, input) => {
        calls.push(args);
        const raw = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ""), "utf8");
        if (args[0] === "encrypt") return { status: 0, output: Buffer.from(`SEALED:${raw.toString("base64")}`) };
        if (args[0] === "decrypt" && raw.toString().startsWith("SEALED:")) {
          return { status: 0, output: Buffer.from(raw.toString().slice(7), "base64") };
        }
        return fail;
      },
    });
    const k2 = await s2.getOrCreateKey(ns, true);
    expect(s2.readPinnedBackendForDiagnostics()).toBe("systemd-creds-user");
    expect((await s2.getOrCreateKey(ns, false)).equals(k2)).toBe(true);
    expect(calls.some((c) => c[0] === "encrypt" && c.includes("--user") && c.includes("--with-key=host"))).toBe(true);
    const idDir = td();
    const machineIdPaths = { etc: j(idDir, "etc-id"), dbus: j(idDir, "dbus-id") };
    const st3 = td();
    const s3 = mkKs(st3, { machineIdPaths });
    const k3 = await s3.getOrCreateKey(ns, true);
    expect(s3.readPinnedBackendForDiagnostics()).toBe("sealed-file");
    wf(machineIdPaths.etc, `${"a".repeat(32)}\n`);
    expect((await mkKs(st3, { machineIdPaths }).getOrCreateKey(ns, false)).equals(k3)).toBe(true);
    const legDir = td();
    wj(j(legDir, "connection-vault.json"), { formatVersion: 1, entries: { a: {} } });
    const sLeg = mkKs(legDir);
    await expect(sLeg.checkAvailability()).rejects.toMatchObject({ code: "connection_vault_locked" });
    await expect(sLeg.getOrCreateKey(ns, false)).rejects.toMatchObject({ code: "connection_vault_locked" });
    const lockStore = mkKs(td());
    const len = await lockStore.runExclusive(() =>
      lockStore.runExclusive(async () => (await lockStore.getOrCreateKey("b".repeat(64), true)).length),
    );
    expect(len).toBe(32);
  });

  it("handles cross-platform spawn, host layout, Windows sandbox, and desktop helpers", async () => {
    const env = preserveWindowsCoreEnv(
      { PATH: "C:\\Tools" },
      { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe", SECRET_TOKEN: "no" },
      "win32",
    );
    expect(env).toMatchObject({ SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" });
    expect(env.SECRET_TOKEN).toBeUndefined();
    const shim = td();
    const [target, cmdFile, dp0, rawBat] = [
      j(shim, "node_modules/pnpm/bin/pnpm.mjs"), j(shim, "pnpm.cmd"), j(shim, "recovery/bin.js"), j(shim, "plain.bat"),
    ];
    wf(target, "console.log('ok');\n");
    wf(cmdFile, '@ECHO off\r\n"%dp0%\\node_modules\\pnpm\\bin\\pnpm.mjs" %*\r\n');
    expect(resolveCrossPlatformSpawn(cmdFile, ["--version"], { platform: "win32", execPath: "/fake/node.exe" }))
      .toMatchObject({ command: "/fake/node.exe", args: [target, "--version"] });
    wf(dp0, "console.log('dp0');\n");
    wf(j(shim, "kulo-tool.cmd"), '@ECHO off\r\n"%~dp0recovery\\bin.js" %*\r\n');
    expect(resolveCrossPlatformSpawn("kulo-tool.cmd", ["check"], {
      platform: "win32", execPath: "/fake/node.exe", env: { PATH: `/none;${shim}` },
    })).toMatchObject({ command: "/fake/node.exe", args: [dp0, "check"] });
    wf(rawBat, "@ECHO off\r\necho hi\r\n");
    const bat = resolveCrossPlatformSpawn(rawBat, ["C:\\My Dir\\", "hello!world"], { platform: "win32" });
    expect([bat.args.slice(0, 4), bat.windowsVerbatimArguments]).toEqual([["/d", "/s", "/v:off", "/c"], true]);
    expect([quoteWindowsCmdArg("C:\\My Dir\\"), quoteWindowsCmdArg("a!b")]).toEqual(['"C:\\My Dir\\\\"', '"a!b"']);
    for (const [arg, pat] of [
      ["bad\narg", /newline/i], ["%PATH%", /variable expansion/i], ["%~dp0", /variable expansion/i],
    ] as const) expect(() => quoteWindowsCmdArg(arg)).toThrow(pat);
    const sup = supervisedCommand([bat.command, ...bat.args], shim, undefined, { windowsVerbatimArguments: true });
    expect(JSON.parse(sup[5]!)).toEqual({ command: [bat.command, ...bat.args], windowsVerbatimArguments: true });
    expect(renderPeerInstaller("posix")).toContain("KULO_PEER_HUB_URL=${KULO_PEER_HUB_URL%/}");
    expect([resolveSystemTarExecutable("win32", { SystemRoot: "C:\\NoWin" }), resolveSystemTarExecutable("linux", {})])
      .toEqual(["tar.exe", "tar"]);
    const dirCases: Array<[Parameters<typeof resolveDefaultHostDataDir>[0], string]> = [
      [{ platform: "darwin", homeDir: "/Users/alice", channel: "release" }, "/Users/alice/Library/Application Support/Kulo"],
      [{ platform: "win32", homeDir: "C:\\Users\\alice", env: { APPDATA: "C:\\AppData" }, channel: "release" }, path.win32.join("C:\\AppData", "Kulo")],
      [{ platform: "linux", homeDir: "/home/alice", env: { XDG_CONFIG_HOME: "/srv/xdg" }, channel: "release" }, "/srv/xdg/Kulo"],
      [{ platform: "linux", homeDir: "/home/alice", env: {}, channel: "dev" }, "/home/alice/.config/Kulo Dev"],
    ];
    for (const [inp, exp] of dirCases) expect(resolveDefaultHostDataDir(inp)).toBe(exp);
    const layout = resolveKuloHostLayout(td());
    expect(readExistingHostRuntimeToken(layout.tokenPath)).toBeUndefined();
    const tok = ensureHostRuntimeToken(layout);
    expect(tok).toMatch(/^[a-f0-9]{64}$/);
    expect([readExistingHostRuntimeToken(layout.tokenPath), readHostRuntimePort(layout)]).toEqual([tok, 0]);
    saveHostRuntimePort(layout, 18442);
    saveHostRuntimePort(layout, 18442);
    expect(readHostRuntimePort(layout)).toBe(18442);
    expect(() => saveHostRuntimePort(layout, 18443)).toThrow("不一致");
    expect(KULO_RUNTIME_INSTANCE_FILES).toEqual(expect.arrayContaining([
      "kulo-runtime-owner.sqlite", "kulo-runtime-owner.sqlite-wal", "kulo-runtime-endpoint.json",
    ]));
    expect(HUB_STATE_LOCK_FILES).toContain("hub-owner.sqlite");
    const ro = td(false);
    const sub = j(ro, "sub");
    wf(j(sub, "locked.txt"), "ro", 0o444);
    fs.chmodSync(sub, 0o555);
    removeReadonlyTreeSync(ro);
    expect(fs.existsSync(ro)).toBe(false);
    const winBase = { workspaceDir: "C:\\p", temporaryDir: "C:\\t", executable: "C:\\node.exe", protectedPaths: ["C:\\.ssh"], port: 3000 };
    expect(buildWindowsSandboxPolicy({ ...winBase, networkBackend: "basic" }).network)
      .toMatchObject({ backend: "basic", localConnectPorts: [], localListenPorts: [] });
    for (const network of [{ offline: true }, { localConnectPorts: [5432] }]) {
      expect(() => buildWindowsSandboxPolicy({ ...winBase, networkBackend: "basic", network })).toThrow(/WFP/i);
    }
    expect(buildWindowsSandboxPolicy({ ...winBase, networkBackend: "wfp", network: { offline: true, localConnectPorts: [5432] } }).network)
      .toMatchObject({ backend: "wfp", offline: true, localConnectPorts: [5432] });
    const basic = ["fs", "bash", "worker-isolation-basic", "worker-wfp-setup-required"];
    const full = ["fs", "bash", "worker-isolation", "worker-wfp-network"];
    const broken = ["fs", "bash", "worker-isolation-unavailable"];
    expect([hasWorkerBasicOrFullIsolation(basic), hasWorkerStrictNetworkIsolation(basic)]).toEqual([true, false]);
    expect([hasWorkerBasicOrFullIsolation(full), hasWorkerStrictNetworkIsolation(full)]).toEqual([true, true]);
    expect(hasWorkerBasicOrFullIsolation(broken)).toBe(false);
    expect(hasWorkerIsolation(makeEnvDescriptor({ id: "w1", platform: "win32", capabilities: basic }))).toBe(true);
    expect(hasWorkerIsolation(makeEnvDescriptor({ id: "w2", platform: "win32", capabilities: broken }))).toBe(false);
    expect([resolvePackagedNodePath("/res", "win32"), resolvePackagedNodePath("/res", "linux")])
      .toEqual([j("/res", "runtime", "node.exe"), j("/res", "runtime", "node")]);
    expect([resolvePackagedRescuePath("/res", "win32"), resolvePackagedRescuePath("/res", "darwin")])
      .toEqual([j("/res", "runtime", "kulo-rescue.cmd"), j("/res", "runtime", "kulo-rescue")]);
    expect([resolveWindowIconPath(assetsDir, "darwin"), resolveWindowIconPath(assetsDir, "win32"), resolveWindowIconPath(assetsDir, "linux")])
      .toEqual([undefined, j(assetsDir, "kulo.ico"), j(assetsDir, "kulo-icon.png")]);
    for (const [plat, dark, f, template] of [
      ["darwin", true, "kulo-trayTemplate.png", true],
      ["win32", true, "kulo-tray-dark.png", false],
      ["linux", false, "kulo-tray-light.png", false],
    ] as const) {
      expect(resolveDesktopTrayIconChoice(assetsDir, plat, false, dark)).toEqual({ iconPath: j(assetsDir, f), template });
    }
    const attDir = td();
    expect(await tryAttachExternalHostRuntime(attDir, {
      readToken: () => "a".repeat(64), discover: async () => ({ url: new URL("http://127.0.0.1:7799/") }),
    })).toEqual({ url: "http://127.0.0.1:7799", token: "a".repeat(64) });
    expect(await tryAttachExternalHostRuntime(attDir, { readToken: () => undefined, discover: vi.fn() })).toBeUndefined();
    const cliWrap = renderLinuxCliWrapper("/opt/Kulo", "Kulo");
    for (const s of ["host|hub|dev|open|join|env|chat", 'exec "$KULO_NODE" "$KULO_CLI" "$@"', 'exec "$KULO_INSTALL_DIR/Kulo" "$@"']) {
      expect(cliWrap).toContain(s);
    }
    expect(renderLinuxRuntimeHostWrapper()).toContain("headless-host.js");
  });
});
