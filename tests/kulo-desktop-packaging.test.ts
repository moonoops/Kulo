import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { IpcMain, IpcMainInvokeEvent, MenuItemConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHostRuntimeToken, HUB_STATE_LOCK_FILES, KULO_RUNTIME_INSTANCE_FILES, preserveWindowsCoreEnv, readExistingHostRuntimeToken, readHostRuntimePort, renderPeerInstaller, resolveDefaultHostDataDir, resolveKuloHostLayout, resolveSystemTarExecutable, saveHostRuntimePort } from "@kulo/env";
import { buildWindowsSandboxPolicy } from "../packages/env/src/isolation-windows.js";
import { hasWorkerBasicOrFullIsolation, hasWorkerStrictNetworkIsolation } from "../packages/env/src/isolation.js";
import { removeReadonlyTreeSync } from "../packages/env/src/platform-fs.js";
import { quoteWindowsCmdArg, resolveCrossPlatformSpawn } from "../packages/env/src/platform-process.js";
import {
  createReleaseManifest, readReleaseIdentity, readReleaseManifest, verifyRelease, writeReleaseManifest,
} from "@kulo/recovery";
import { supervisedCommand } from "../packages/env/src/worker-supervisor.js";
import { LinuxConnectionKeyStore } from "../packages/hub/src/linux-keystore.js";
import { hasWorkerIsolation } from "../packages/hub/src/env-routing-policy.js";
import { tryAttachExternalHostRuntime } from "../packages/desktop/src/shell-lifecycle.js";
import {
  resolveDesktopAppIdentity, resolveDesktopTrayIconChoice, resolvePackagedNodePath,
  resolvePackagedRescuePath, resolveWindowIconPath,
} from "../packages/desktop/src/desktop-config.js";
import { createDesktopIntentQueue, type DesktopBootIntent } from "../packages/desktop/src/shell-lifecycle.js";
import {
  createDesktopContextMenuTemplate, createDesktopMenuTemplate, createMainWindowCloseController,
  DESKTOP_APP_COMMANDS, isDesktopAppCommand, shouldRevealWindowForCommand, type DesktopAppCommand,
} from "../packages/desktop/src/desktop-menu.js";
import {
  configureDesktopPreferenceHandlers, createDesktopPreferencesStore, DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  DEFAULT_DESKTOP_PREFERENCES, DESKTOP_PREFERENCES_CHANNELS, DESKTOP_PREFERENCES_FILENAME,
  readDesktopPreferencesFile, writeDesktopPreferencesFile,
} from "../packages/desktop/src/desktop-preferences.js";
import {
  createDesktopTrayController, createDesktopTrayMenuTemplate, loadDesktopTrayIcon, type ManagedTray,
} from "../packages/desktop/src/desktop-tray.js";
import {
  createDesktopNotifications, formatDockBadgeText, normalizeDesktopBadgeCount, normalizeDesktopNotificationPayload,
} from "../packages/desktop/src/notifications.js";
import {
  createDesktopWindowStateStore, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, DESKTOP_WINDOW_STATE_FILENAME,
  MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, readDesktopWindowStateFile, resolveWindowLaunchOptions,
  writeDesktopWindowStateFile, type DisplayWorkAreaLike, type ManagedWindowForState, type WindowRect,
  type WindowStateEventName,
} from "../packages/desktop/src/window-state.js";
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
import { makeExecutable, readJson, useTempDir, writeFile, writeJson, writeTree } from "./helpers/temp-env.js";

const execFileAsync = promisify(execFile);
const j = path.join;
const [ex, ln, ch, rm] = [fs.existsSync, fs.symlinkSync, fs.chmodSync, fs.rmSync];
const [DEV_ID, REL_ID, KDEV] = ["io.kulo.desktop.dev", "io.kulo.desktop", "Kulo Dev"];
const urlPath = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const desktopRoot = urlPath("../packages/desktop/").replace(/\/$/, "");
const assetsDir = urlPath("../packages/desktop/assets");
const nativeIt = process.platform === "darwin" ? it : it.skip;
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const td = (auto = true) => useTempDir("kulo-pkg-", { autoCleanup: auto });
const md = (p: string) => fs.mkdirSync(p, { recursive: true });
const rf = (p: string) => fs.readFileSync(p, "utf8");
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const rej = (p: unknown, m: string | RegExp) => expect(p).rejects.toThrow(m);
const calls = (m: { mock: { calls: unknown[][] } }) => m.mock.calls.length;
const lastArg = (m: { mock: { calls: unknown[][] } }) => m.mock.calls.at(-1)?.[0];
const adv = (ms: number) => vi.advanceTimersByTime(ms);
const relink = (target: string, out: string, type?: fs.symlink.Type) => {
  fs.renameSync(target, out);
  ln(out, target, type);
};
const clickMenu = (i?: MenuItemConstructorOptions) => i?.click?.({} as never, undefined, {} as never);
const mkPkg = (dir: string, name: string, extra: Record<string, string> = {}) => writeTree(dir, {
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, type: "module", main: "dist/index.js" }),
  [`node_modules/${name}/dist/index.js`]: 'throw new Error("no");', ...extra,
});

function makeThinMachO(cpu: number, uuidHex: string): Buffer {
  const buf = Buffer.alloc(64);
  for (const [o, v] of [[0, 0xfeedfacf], [4, cpu], [16, 1], [20, 24], [32, 0x1b], [36, 24]] as const) buf.writeUInt32LE(v, o);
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

const disp = (x: number, y: number, width: number, height: number): DisplayWorkAreaLike =>
  ({ workArea: { x, y, width, height } });
const box = (x: number, y: number, width: number, height: number): WindowRect => ({ x, y, width, height });
const macbook = disp(0, 25, 1512, 957);
const minDims = { minWidth: MIN_WINDOW_WIDTH, minHeight: MIN_WINDOW_HEIGHT };
const rect = (x: number, y: number, width: number, height: number, isMaximized = false, isFullScreen = false) =>
  ({ x, y, width, height, isMaximized, isFullScreen });

function withRoDir(fn: (dir: string) => void) {
  const dir = td();
  ch(dir, 0o500);
  try {
    fn(dir);
  } finally {
    ch(dir, 0o700);
  }
}

function mkSymJson(filename: string, data: unknown) {
  const out = j(td(), "out.json");
  writeJson(out, data, 0o600);
  const link = j(td(), filename);
  ln(out, link);
  return { out, link };
}

function fakeWindow(bounds: WindowRect, echoNormal = false) {
  const map = new Map<WindowStateEventName, Set<() => void>>();
  const s = { destroyed: false, visible: false, minimized: false, maximized: false, fullScreen: false };
  let cur: WindowRect = { ...bounds };
  let norm: WindowRect = { ...bounds };
  const emit = (ev: WindowStateEventName) => {
    for (const fn of [...(map.get(ev) ?? [])]) fn();
  };
  return {
    s, emit,
    isDestroyed: () => s.destroyed, isVisible: () => s.visible, isMinimized: () => s.minimized,
    isMaximized: () => s.maximized, isFullScreen: () => s.fullScreen,
    getBounds: () => ({ ...cur }),
    getNormalBounds: () => ((s.maximized || s.fullScreen) && echoNormal ? { ...cur } : { ...norm }),
    show: vi.fn(() => (s.visible = true)),
    maximize: vi.fn(() => {
      s.maximized = true;
      cur = { ...macbook.workArea };
      emit("resize");
      emit("maximize");
    }),
    setFullScreen: vi.fn(),
    on: (ev: WindowStateEventName, fn: () => void) => {
      const set = map.get(ev) ?? new Set();
      set.add(fn);
      map.set(ev, set);
    },
    removeListener: (ev: WindowStateEventName, fn: () => void) => map.get(ev)?.delete(fn),
    setBounds: (b: WindowRect, n?: WindowRect) => {
      cur = { ...b };
      if (n) norm = { ...n };
      else if (!s.maximized && !s.fullScreen && !s.minimized) norm = { ...b };
    },
    listenerCount: (ev: WindowStateEventName) => map.get(ev)?.size ?? 0,
  } satisfies ManagedWindowForState & Record<string, unknown>;
}

function mountWin(
  dataDir: string,
  bounds?: WindowRect,
  opts: { debounceMs?: number; echoNormal?: boolean; reveal?: boolean; onLog?: (m: string) => void } = {},
) {
  const store = createDesktopWindowStateStore({ dataDir, debounceMs: opts.debounceMs, onLog: opts.onLog });
  const launch = store.resolveLaunchOptions([macbook], macbook);
  const b = bounds ?? { x: launch.x ?? 66, y: launch.y ?? 40, width: launch.width, height: launch.height };
  const win = fakeWindow(b, opts.echoNormal);
  store.attach(win, launch);
  if (opts.reveal !== false) store.reveal(win);
  const file = j(dataDir, DESKTOP_WINDOW_STATE_FILENAME);
  const act = (
    st?: Partial<typeof win.s>,
    nb?: WindowRect,
    evs: WindowStateEventName | WindowStateEventName[] = [],
    aOpts: { n?: WindowRect; flush?: boolean; detach?: boolean } = {},
  ) => {
    if (st) Object.assign(win.s, st);
    if (nb) win.setBounds(nb, aOpts.n);
    for (const ev of Array.isArray(evs) ? evs : [evs]) win.emit(ev);
    if (aOpts.flush) store.flush();
    if (aOpts.detach) store.detach();
  };
  return { store, launch, win, file, act, read: () => readDesktopWindowStateFile(file) };
}

describe("packaged release identity, recovery runtime, links, broker, and CLI drivers", () => {
  it("finalizes packaged release identity after mutations and syncs bundle.json", async () => {
    const root = td();
    const [app, runtime] = [j(root, `${KDEV}.app/Contents/Resources/app`), j(root, `${KDEV}.app/Contents/Resources/runtime`)];
    fs.cpSync(urlPath("../packages/recovery/dist"), j(app, "node_modules/@kulo/recovery/dist"), { recursive: true });
    const pkgFile = j(app, "package.json");
    const pkg = { name: "@kulo/desktop", version: "0.1.0", type: "module", main: "dist/main.js" };
    writeTree(app, {
      "node_modules/@kulo/recovery/package.json": '{"name":"@kulo/recovery","type":"module","main":"dist/index.js"}',
      "package.json": JSON.stringify({ ...pkg, private: true, scripts: { build: "tsc" } }),
      "dist/runtime.js": "export {};\n", "web/dist/index.html": "<html></html>",
    });
    const opts = { version: "0.1.0", kind: "custom" as const, sourceTreeHash: "a".repeat(64), shellVersion: "0.1.0", checks: ["closed-dependencies"] };
    const before = await createReleaseManifest(app, opts);
    writeReleaseManifest(app, before);
    const bundle = { appId: DEV_ID, appVersion: "0.1.0", sourceTreeHash: opts.sourceTreeHash, releaseId: before.id };
    writeJson(j(runtime, "bundle.json"), bundle);
    writeJson(pkgFile, pkg);
    await rej(verifyRelease(app, before, { full: true }), "版本文件");
    const fin = await finalizePackagedRelease(app, runtime, opts);
    const full = readReleaseManifest(app);
    expect([
      fin.id !== before.id, full.id, readReleaseIdentity(app).id,
      full.files.find((e) => e.path === "package.json")?.sha256,
      perm(j(app, "kulo-release.json")), perm(j(app, "kulo-release.identity.json")),
    ]).toEqual([true, fin.id, fin.id, sha256(fs.readFileSync(pkgFile)), 0o644, 0o644]);
    expect(readJson(j(runtime, "bundle.json"))).toEqual({ ...bundle, releaseId: fin.id });
    await expect(verifyRelease(app, full, { full: true })).resolves.toBeUndefined();
    fs.appendFileSync(pkgFile, "\n");
    await rej(verifyRelease(app, full, { full: true }), "版本文件");
  });

  nativeIt("prepares and verifies recovery cleanup runtime and rejects tampering/links", async () => {
    const helperSrc = urlPath("../packages/env/dist/macos-worker-cleanup");
    const mkRt = () => {
      const root = td();
      const [app, runtime] = [j(root, "app"), j(root, "runtime")];
      mkPkg(app, "@kulo/recovery", { "package.json": '{"name":"fixture","type":"module"}', "node_modules/@kulo/recovery/dist/bin.js": 'throw new Error("no");' });
      mkPkg(app, "@kulo/env");
      writeFile(j(runtime, "node"), "existing-node-runtime");
      const bin = j(app, "node_modules/@kulo/env/dist/macos-worker-cleanup");
      fs.copyFileSync(helperSrc, bin);
      return { root, app, runtime, bin, recDir: j(runtime, "recovery") };
    };
    const f = mkRt();
    await prepareRecoveryRuntime(f.app, f.runtime);
    const [bin, metaFile] = [j(f.recDir, "macos-worker-cleanup"), j(f.recDir, "kulo-cleanup-runtime.json")];
    const meta = readJson<Record<string, unknown>>(metaFile);
    expect([meta, perm(bin), rf(j(f.runtime, "node"))])
      .toEqual([{ formatVersion: 1, file: "macos-worker-cleanup", sha256: sha256(fs.readFileSync(bin)) }, 0o500, "existing-node-runtime"]);
    rm(j(f.app, "node_modules"), { recursive: true });
    await expect(verifyRecoveryCleanupRuntime(f.recDir)).resolves.toBeUndefined();
    ch(bin, 0o700);
    fs.appendFileSync(bin, Buffer.from([0]));
    ch(bin, 0o500);
    await rej(verifyRecoveryCleanupRuntime(f.recDir), "摘要");
    ch(metaFile, 0o600);
    writeJson(metaFile, { ...meta, file: "../macos-worker-cleanup" });
    await rej(verifyRecoveryCleanupRuntime(f.recDir), "清单无效");
    const missing = mkRt();
    rm(missing.bin);
    await expect(prepareRecoveryRuntime(missing.app, missing.runtime)).rejects.toMatchObject({ code: "ENOENT" });
    const linked = mkRt();
    relink(linked.bin, j(linked.root, "outside"));
    await rej(prepareRecoveryRuntime(linked.app, linked.runtime), "稳定包内的普通文件");
  });

  it("preserves connector broker precedence, symlink safety, and SHA-256 verification", async () => {
    const file = `kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
    const brokerFx = () => {
      const root = td();
      const [source, base, payload] = [j(root, "source"), j(root, "base"), j(root, "payload")];
      const srcN = j(source, "packages/hub/native");
      md(srcN);
      for (const dir of [base, payload]) {
        md(j(dir, "node_modules/@kulo/hub/native"));
        mkPkg(dir, "@kulo/hub", { "package.json": '{"name":"b","type":"module"}' });
      }
      const [baseN, payN] = [j(base, "node_modules/@kulo/hub/native"), j(payload, "node_modules/@kulo/hub/native")];
      const wr = (d: string, t: string, m = 0o751, n = file) => {
        const p = j(d, n);
        writeFile(p, t);
        ch(p, m);
      };
      const out = j(payN, file);
      const opts = { workspaceRoot: source, basePayloadRoot: base };
      return {
        root, source, srcN, baseN, payN, wr, out,
        run: (o: Record<string, unknown> = opts) => preserveConnectorBroker(payload, o),
      };
    };
    const f1 = brokerFx();
    f1.wr(f1.baseN, "trusted-base");
    writeFile(j(f1.payN, "kulo-native-applications"), "new");
    writeTree(f1.baseN, { "kulo-native-applications": "old", "unrelated-native": "ignored" });
    await f1.run();
    expect([rf(f1.out), perm(f1.out), fs.readdirSync(f1.payN).sort()])
      .toEqual(["trusted-base", 0o751, [file, "kulo-native-applications"].sort()]);
    const f2 = brokerFx();
    f2.wr(f2.srcN, "source-built", 0o750);
    f2.wr(f2.baseN, "older-base");
    await f2.run();
    expect([rf(f2.out), perm(f2.out)]).toEqual(["source-built", 0o750]);
    f2.wr(f2.payN, "deployed", 0o700);
    f2.wr(f2.srcN, "other");
    await f2.run();
    expect([rf(f2.out), perm(f2.out)]).toEqual(["deployed", 0o700]);
    const fOpt = brokerFx();
    await fOpt.run({ workspaceRoot: fOpt.source });
    await fOpt.run();
    expect(fs.readdirSync(fOpt.payN)).toEqual([]);
    for (const loc of ["srcN", "baseN", "payN"] as const) {
      const f = brokerFx();
      const out = j(f.root, "out");
      writeFile(out, "outside", 0o751);
      ln(out, j(f[loc], file));
      await rej(f.run(), "可执行的普通文件");
      expect(rf(out)).toBe("outside");
    }
    for (const [up, msg] of [[false, "普通目录"], [true, "制品外部"]] as const) {
      const f = brokerFx();
      f.wr(f.baseN, "out");
      relink(up ? path.dirname(f.baseN) : f.baseN, j(f.root, "esc"), "dir");
      await rej(f.run(), msg);
    }
    const fStr = brokerFx();
    const lin = { workspaceRoot: fStr.source, platform: "linux", arch: "x64", required: true };
    await rej(fStr.run(lin), "缺少必需的手机连接模块");
    const bytes = Buffer.from("fake-linux-broker");
    fStr.wr(fStr.srcN, bytes.toString(), 0o755, "kulo-connector-linux-x64");
    const man = j(fStr.root, "manifest.json");
    const sOpts = { ...lin, verifyManifest: true, connectorManifestPath: man };
    const setSha = (sha: string) => writeJson(man, {
      formatVersion: 1, binaries: { "linux-x64": { filename: "kulo-connector-linux-x64", sha256: sha } },
    });
    setSha("0".repeat(64));
    await rej(fStr.run(sOpts), "SHA-256 校验失败");
    setSha(sha256(bytes));
    await expect(fStr.run(sOpts)).resolves.toBeUndefined();
  });

  it("prepares agent CLIs, repairs links, materializes Windows deps, and preserves cache", async () => {
    const req = createRequire(import.meta.url);
    const nativeJs = j(path.dirname(req.resolve("agent-browser/package.json", { paths: [urlPath("../packages/env")] })), "scripts/native.js");
    const mkCli = (plat: "darwin" | "linux", arch: string) => {
      const root = td();
      const [br, dk] = [j(root, "node_modules/agent-browser"), j(root, "node_modules/agent-desktop")];
      const hName = plat === "darwin"
        ? `bin/agent-desktop-macos-helper-darwin-${arch}`
        : `bin/agent-desktop-linux-clipboard-owner-linux-${arch}`;
      writeTree(root, {
        "package.json": '{"name":"env-fixture"}',
        "node_modules/agent-browser/package.json": '{"name":"agent-browser","type":"module","bin":{"agent-browser":"bin/agent-browser.js"}}',
        "node_modules/agent-browser/bin/agent-browser.js": "launcher",
        [`node_modules/@agent-browser/cli-${plat}-${arch}/bin/agent-browser`]: "browser-native",
        "node_modules/agent-desktop/package.json": '{"name":"agent-desktop","bin":{"agent-desktop":"bin/agent-desktop"}}',
        [`node_modules/agent-desktop/bin/agent-desktop-${plat}-${arch}`]: "desktop-native",
        [`node_modules/agent-desktop/${hName}`]: "helper-bin",
      });
      if (plat === "darwin") {
        md(j(br, "scripts"));
        fs.copyFileSync(nativeJs, j(br, "scripts/native.js"));
      } else {
        writeFile(j(br, "scripts/native.js"),
          'export const nativeTarget = (p, a) => p + "-" + a\nexport const findNativeBinary = (d, t) => d + "/../@agent-browser/cli-" + t + "/bin/agent-browser"');
      }
      return { root, br, dk, helper: j(dk, hName) };
    };
    const mac = mkCli("darwin", process.arch);
    await prepareMacAgentClis(mac.root);
    for (const [name, dir] of [["agent-browser", mac.br], ["agent-desktop", mac.dk]] as const) {
      const bin = readJson<{ bin: Record<string, string> }>(dir, "package.json").bin[name]!;
      expect([bin, perm(path.resolve(dir, bin)) & 0o111]).toEqual([`./bin/${name}-darwin-${process.arch}`, 0o111]);
    }
    expect(rf(j(mac.dk, "bin/agent-desktop-macos-helper"))).toBe("helper-bin");
    await expect(assertClosedLinks(mac.root)).resolves.toBeUndefined();
    const macBad = mkCli("darwin", process.arch);
    rm(macBad.helper);
    await expect(prepareMacAgentClis(macBad.root)).rejects.toMatchObject({ code: "ENOENT" });
    const lin = mkCli("linux", "x64");
    await prepareAgentClis(lin.root, { platform: "linux", arch: "x64" });
    expect([
      rf(j(lin.dk, "bin/agent-desktop-linux-clipboard-owner")),
      readJson<{ bin: Record<string, string> }>(lin.dk, "package.json").bin["agent-desktop"],
    ]).toEqual(["helper-bin", "./bin/agent-desktop-linux-x64"]);

    const selfRel = "node_modules/.pnpm/node_modules/@kulo/desktop";
    const [stage, other, badStage] = [td(), td(), td()];
    const self = j(stage, selfRel);
    md(path.dirname(self));
    ln(path.relative(path.dirname(self), desktopRoot), self, "dir");
    await repairDeployedSelfLink(stage);
    expect(fs.realpathSync(self)).toBe(fs.realpathSync(stage));
    await expect(assertClosedLinks(stage)).resolves.toBeUndefined();
    await expect(repairDeployedSelfLink(stage)).resolves.toBeUndefined();
    md(path.dirname(j(badStage, selfRel)));
    ln(other, j(badStage, selfRel), "dir");
    await rej(repairDeployedSelfLink(badStage), "未知位置");
    ln("missing", j(stage, "broken"));
    await expect(assertClosedLinks(stage)).rejects.toMatchObject({ code: "ENOENT" });
    rm(j(stage, "broken"));
    ln(other, j(stage, "ext"), "dir");
    await rej(assertClosedLinks(stage), "指向包外");

    const win = td();
    writeFile(j(win, "node_modules/.pnpm/demo@1.0.0/node_modules/demo/index.js"), "export const ok = 1;\n");
    md(path.dirname(j(win, selfRel)));
    ln(win, j(win, selfRel), "dir");
    ln(".pnpm/demo@1.0.0/node_modules/demo", j(win, "node_modules/demo"), "dir");
    await materializeWindowsNodeModules(win, win);
    const stat = fs.lstatSync(j(win, "node_modules/demo"));
    expect([ex(j(win, selfRel)), stat.isDirectory() && !stat.isSymbolicLink(), rf(j(win, "node_modules/demo/index.js")).includes("ok = 1")])
      .toEqual([false, true, true]);

    const mkWs = () => {
      const root = td();
      const st = {
        projects: { [root]: { name: "ws", version: "1" } },
        settings: { dev: true, production: false, nodeLinker: "isolated" },
        filteredInstall: false, lastValidatedTimestamp: 1,
      };
      const orig = `${JSON.stringify(st, null, 2)}\n`;
      writeTree(root, {
        "package.json": '{"name":"ws"}', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "pnpm-workspace.yaml": "packages: []\n", "node_modules/.modules.yaml": "included: dev\n",
        "node_modules/.pnpm-workspace-state-v1.json": orig,
      });
      const cache = j(root, "node_modules/.pnpm-workspace-state-v1.json");
      return { root, cache, st, orig, upd: (p: Record<string, unknown>) => writeJson(cache, { ...st, ...p }) };
    };
    const w1 = mkWs();
    const prod = { dev: false, production: true, nodeLinker: "hoisted" };
    expect(await withPreservedWorkspaceState(w1.root, async () => {
      w1.upd({ settings: prod });
      return "deployed";
    })).toBe("deployed");
    expect(rf(w1.cache)).toBe(w1.orig);
    await rej(withPreservedWorkspaceState(w1.root, async () => {
      w1.upd({ settings: { ...w1.st.settings, production: true } });
      throw new Error("deploy failed");
    }), "deploy failed");
    expect(rf(w1.cache)).toBe(w1.orig);
    for (const mutate of [
      (w: ReturnType<typeof mkWs>) => {
        w.upd({ settings: { ...w.st.settings, production: true } });
        writeFile(j(w.root, "pnpm-workspace.yaml"), "packages: [packages/*]\n");
      },
      (w: ReturnType<typeof mkWs>) => w.upd({ projects: {}, settings: { ...w.st.settings, production: true } }),
    ]) {
      const w = mkWs();
      await rej(withPreservedWorkspaceState(w.root, async () => mutate(w)), "工作区依赖或配置发生变化");
      expect(rf(w.cache)).not.toBe(w.orig);
    }
  });
});

describe("macOS signing, channels, Mach-O UUIDs, and packaging scripts", () => {
  it("parses/prioritizes signing identities, enforces fallbacks, and resolves channels", async () => {
    const idLine = (i: number, ch: string, label: string, extra = "") => `  ${i}) ${ch.repeat(40)} "${label}"${extra}`;
    const apple = "Apple Development: Example Dev (TEAM123456)";
    const devId = "Developer ID Application: Example Corp (TEAM123456)";
    const ids = [
      idLine(1, "1", "Revoked Dev", " (CSSMERR_TP_CERT_REVOKED)"),
      idLine(2, "2", apple), idLine(3, "3", devId), idLine(4, "4", "Kulo Local Dev"), "     4 valid identities found",
    ].join("\n");
    expect(parseCodeSigningIdentities(ids)).toHaveLength(3);
    const resId = (signIdentity: string, list?: string) =>
      resolveMacSignIdentity({ signIdentity, ...(list !== undefined ? { listIdentities: async () => list } : {}) });
    const noKulo = ids.split("\n").filter((l) => !l.includes("Kulo")).join("\n");
    const onlyDev = idLine(1, "2", apple);
    for (const [sig, list, exp] of [
      ["Custom Cert", undefined, { identity: "Custom Cert", source: "explicit", useTimestamp: false }],
      ["adhoc", undefined, { identity: "-", source: "explicit-adhoc" }],
      ["", ids, { identity: "4".repeat(40), source: "auto", useTimestamp: false }],
      ["", noKulo, { identity: "3".repeat(40), source: "auto", useTimestamp: true }],
      ["", onlyDev, { identity: "2".repeat(40), source: "auto", useTimestamp: false }],
      ["", "0 valid identities found", { identity: "-", source: "fallback-adhoc" }],
    ] as const) await expect(resId(sig, list)).resolves.toMatchObject(exp);
    await rej(resId("--bad"), "无效");
    const mkRun = () => {
      const log: string[][] = [];
      const run = vi.fn(async (_f: string, a: string[]) => {
        log.push(a);
        return { stdout: "", stderr: "" };
      });
      return { log, run };
    };
    const sign = (o: Record<string, unknown>, app = `/tmp/${KDEV}.app`) => signMacAppBundle(app, o);
    const baseArgs = ["--force", "--deep", "--sign"];
    const r1 = mkRun();
    await sign({ signIdentity: "", listIdentities: async () => onlyDev, run: r1.run });
    expect(r1.log[0]).toEqual([...baseArgs, "2".repeat(40), "--preserve-metadata=entitlements", "--timestamp=none", `/tmp/${KDEV}.app`]);
    const locked = vi.fn(async (_f: string, a: string[]) => {
      if (a[3] !== "-") throw new Error("errSecInteractionNotAllowed");
      return { stdout: "", stderr: "" };
    });
    const devLine = idLine(1, "1", devId);
    expect(await sign({ signIdentity: "", listIdentities: async () => onlyDev, run: locked })).toMatchObject({ identity: "-", source: "fallback-adhoc" });
    await rej(sign({ signIdentity: devId, run: locked }), "errSecInteractionNotAllowed");
    await rej(sign({ signIdentity: "", listIdentities: async () => devLine, run: locked }), "禁止静默降级");
    const r2 = mkRun();
    await sign({ signIdentity: "adhoc", appId: REL_ID, run: r2.run }, "/tmp/Kulo.app");
    expect(r2.log[0]).toEqual([...baseArgs, "-", "--preserve-metadata=entitlements", "--identifier", REL_ID, "/tmp/Kulo.app"]);
    expect([resolveDesktopChannel({}), resolveDesktopChannel({ channel: "release" })]).toEqual([
      { channel: "dev", appName: KDEV, appId: DEV_ID },
      { channel: "release", appName: "Kulo", appId: REL_ID },
    ]);
    expect(() => resolveDesktopChannel({ channel: "beta" })).toThrow("无效的桌面发布通道");
    const dir = td();
    for (const [kuloChannel, productName, bundleId, sessionPartition] of [
      ["dev", KDEV, DEV_ID, "persist:kulo-dev"],
      ["release", "Kulo", REL_ID, "persist:kulo"],
    ] as const) {
      const p = j(dir, `${kuloChannel}.json`);
      writeJson(p, { productName, kuloChannel });
      expect(resolveDesktopAppIdentity(p)).toEqual({ channel: kuloChannel, appName: productName, bundleId, sessionPartition });
    }
  });

  it("rewrites Thin/Fat32/Fat64 Mach-O UUIDs and audits scripts/NSIS/release.yml", async () => {
    const [ARM, X64, U_HEX] = [0x0100000c, 0x01000007, "4c4c448455553144a1042ea30dd34d47"];
    const [arm64, x64] = [makeThinMachO(ARM, U_HEX), makeThinMachO(X64, U_HEX)];
    const patchU = (b: Buffer, appId: string, role = "main") => patchMachOUuidBuffer(b, { appId, role });
    const [devA, devB, rel, helper] = [
      patchU(arm64, DEV_ID), patchU(arm64, DEV_ID), patchU(arm64, REL_ID), patchU(arm64, DEV_ID, "helper"),
    ];
    const devUuid = devA.slices[0]!.patchedUuid;
    expect([devA.buffer.equals(devB.buffer), devUuid !== "4C4C4484-5555-3144-A104-2EA30DD34D47", readMachOUuidsFromBuffer(devA.buffer)])
      .toEqual([true, true, [{ cpuType: ARM, uuid: devUuid }]]);
    expect([rel.slices[0]!.patchedUuid, helper.slices[0]!.patchedUuid]).not.toContain(devUuid);
    for (const [is64, appId] of [[false, DEV_ID], [true, REL_ID]] as const) {
      const p = patchU(makeFatMachO(is64, [[ARM, arm64], [X64, x64]]), appId);
      expect([p.slices.length, p.slices[0]!.patchedUuid !== p.slices[1]!.patchedUuid, readMachOUuidsFromBuffer(p.buffer).map((s) => s.uuid)])
        .toEqual([2, true, p.slices.map((s) => s.patchedUuid)]);
    }
    const bundle = j(td(), `${KDEV}.app`);
    const launchers = [`Contents/MacOS/${KDEV}`, ...["", " (GPU)", " (Plugin)", " (Renderer)"].map((s) => `Contents/Frameworks/${KDEV} Helper${s}.app/Contents/MacOS/${KDEV} Helper${s}`)];
    for (const p of launchers) writeFile(j(bundle, p), arm64);
    const [fw, nodeBin] = [j(bundle, "Contents/Frameworks/Electron Framework.framework/Electron Framework"), j(bundle, "Contents/Resources/runtime/node")];
    writeFile(fw, arm64);
    writeFile(nodeBin, arm64);
    const patched = await patchMacAppBundleUuids(bundle, { appId: DEV_ID, appName: KDEV });
    expect([new Set(patched.map((p) => p.slices[0]!.patchedUuid)).size, fs.readFileSync(fw).equals(arm64), fs.readFileSync(nodeBin).equals(arm64)])
      .toEqual([5, true, true]);
    const scriptsDir = path.resolve("packages/desktop/scripts");
    for (const entry of fs.readdirSync(scriptsDir).filter((f) => f.endsWith(".mjs"))) {
      for (const m of rf(j(scriptsDir, entry)).matchAll(/\bimport\(\s*([^)]+)\)/g)) {
        const arg = m[1]!.trim();
        if (!/^['"`]/.test(arg)) expect(arg, `${entry}: ${arg}`).toMatch(/^pathToFileURL\(/);
      }
    }
    const nsi = rf(urlPath("../packages/desktop/scripts/nsis/installer.nsi"));
    for (const s of ['!include "LogicLib.nsh"', "ManifestLongPathAware true", "ReserveFile /plugin nsExec.dll"]) expect(nsi).toContain(s);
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
    const patched = await patchMachOUuidFile(copy, { appId: DEV_ID, role: "main" });
    await execFileAsync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", `${DEV_ID}.test`, copy]);
    await execFileAsync("/usr/bin/codesign", ["--verify", "--strict", copy]);
    const { stdout: dump } = await execFileAsync("/usr/bin/dwarfdump", ["--uuid", copy]);
    for (const s of patched.slices) expect([dump.includes(s.patchedUuid), dump.includes(s.originalUuid)]).toEqual([true, false]);
    expect((await execFileAsync(copy, ["kulo-uuid-ok"])).stdout.trim()).toBe("kulo-uuid-ok");
  });
});

describe("cross-platform host, Linux keystore, Windows sandbox, and desktop helpers", () => {
  it("supports LinuxConnectionKeyStore 3-tier fallback, legacy guard, and re-entrant lock", async () => {
    const ns = "a".repeat(64);
    const [ok, fail] = [{ status: 0, output: Buffer.alloc(0) }, { status: 1, output: Buffer.alloc(0) }];
    const mkKs = (stateDir: string, over: Omit<ConstructorParameters<typeof LinuxConnectionKeyStore>[0], "stateDir"> = {}) =>
      new LinuxConnectionKeyStore({ stateDir, secretToolPaths: [], systemdCredsPaths: [], ...over });
    const verifyTier = async (ks: LinuxConnectionKeyStore, backend: string) => {
      const k = await ks.getOrCreateKey(ns, true);
      expect([k.length, ks.readPinnedBackendForDiagnostics(), (await ks.getOrCreateKey(ns, false)).equals(k)])
        .toEqual([32, backend, true]);
      return k;
    };
    const secrets = new Map<string, string>();
    const s1 = mkKs(td(), {
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      secretToolPaths: [makeExecutable(td(), "secret-tool")],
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
    await verifyTier(s1, "secret-service");
    const calls: string[][] = [];
    const s2 = mkKs(td(), {
      systemdCredsPaths: [makeExecutable(td(), "systemd-creds")],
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
    await verifyTier(s2, "systemd-creds-user");
    expect(calls.some((c) => c[0] === "encrypt" && c.includes("--user") && c.includes("--with-key=host"))).toBe(true);
    const [idDir, st3] = [td(), td()];
    const machineIdPaths = { etc: j(idDir, "etc-id"), dbus: j(idDir, "dbus-id") };
    const k3 = await verifyTier(mkKs(st3, { machineIdPaths }), "sealed-file");
    writeFile(machineIdPaths.etc, `${"a".repeat(32)}\n`);
    expect((await mkKs(st3, { machineIdPaths }).getOrCreateKey(ns, false)).equals(k3)).toBe(true);
    const legDir = td();
    writeJson(j(legDir, "connection-vault.json"), { formatVersion: 1, entries: { a: {} } });
    const sLeg = mkKs(legDir);
    await expect(sLeg.checkAvailability()).rejects.toMatchObject({ code: "connection_vault_locked" });
    await expect(sLeg.getOrCreateKey(ns, false)).rejects.toMatchObject({ code: "connection_vault_locked" });
    const lockStore = mkKs(td());
    expect(await lockStore.runExclusive(() =>
      lockStore.runExclusive(async () => (await lockStore.getOrCreateKey("b".repeat(64), true)).length),
    )).toBe(32);
  });

  it("handles cross-platform spawn, host layout, Windows sandbox, and desktop helpers", async () => {
    const [sp, pol, iso, strictIso] = [
      resolveCrossPlatformSpawn, buildWindowsSandboxPolicy, hasWorkerBasicOrFullIsolation, hasWorkerStrictNetworkIsolation,
    ];
    const env = preserveWindowsCoreEnv(
      { PATH: "C:\\Tools" },
      { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe", SECRET_TOKEN: "no" },
      "win32",
    );
    expect(env).toMatchObject({ SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" });
    expect(env.SECRET_TOKEN).toBeUndefined();
    const shim = td();
    writeTree(shim, {
      "node_modules/pnpm/bin/pnpm.mjs": "console.log('ok');\n",
      "pnpm.cmd": '@ECHO off\r\n"%dp0%\\node_modules\\pnpm\\bin\\pnpm.mjs" %*\r\n',
      "recovery/bin.js": "console.log('dp0');\n",
      "kulo-tool.cmd": '@ECHO off\r\n"%~dp0recovery\\bin.js" %*\r\n',
      "plain.bat": "@ECHO off\r\necho hi\r\n",
    });
    const node = "/fake/node.exe";
    expect(sp(j(shim, "pnpm.cmd"), ["--version"], { platform: "win32", execPath: node }))
      .toMatchObject({ command: node, args: [j(shim, "node_modules/pnpm/bin/pnpm.mjs"), "--version"] });
    expect(sp("kulo-tool.cmd", ["check"], { platform: "win32", execPath: node, env: { PATH: `/none;${shim}` } }))
      .toMatchObject({ command: node, args: [j(shim, "recovery/bin.js"), "check"] });
    const bat = sp(j(shim, "plain.bat"), ["C:\\My Dir\\", "hello!world"], { platform: "win32" });
    expect([bat.args.slice(0, 4), bat.windowsVerbatimArguments, quoteWindowsCmdArg("C:\\My Dir\\"), quoteWindowsCmdArg("a!b")])
      .toEqual([["/d", "/s", "/v:off", "/c"], true, '"C:\\My Dir\\\\"', '"a!b"']);
    for (const [arg, pat] of [["bad\narg", /newline/i], ["%PATH%", /variable expansion/i], ["%~dp0", /variable expansion/i]] as const) {
      expect(() => quoteWindowsCmdArg(arg)).toThrow(pat);
    }
    const sup = supervisedCommand([bat.command, ...bat.args], shim, undefined, { windowsVerbatimArguments: true });
    expect(JSON.parse(sup[5]!)).toEqual({ command: [bat.command, ...bat.args], windowsVerbatimArguments: true });
    expect(renderPeerInstaller("posix")).toContain("KULO_PEER_HUB_URL=${KULO_PEER_HUB_URL%/}");
    expect([resolveSystemTarExecutable("win32", { SystemRoot: "C:\\NoWin" }), resolveSystemTarExecutable("linux", {})]).toEqual(["tar.exe", "tar"]);
    for (const [inp, exp] of [
      [{ platform: "darwin", homeDir: "/Users/alice", channel: "release" }, "/Users/alice/Library/Application Support/Kulo"],
      [{ platform: "win32", homeDir: "C:\\Users\\alice", env: { APPDATA: "C:\\AppData" }, channel: "release" }, path.win32.join("C:\\AppData", "Kulo")],
      [{ platform: "linux", homeDir: "/home/alice", env: { XDG_CONFIG_HOME: "/srv/xdg" }, channel: "release" }, "/srv/xdg/Kulo"],
      [{ platform: "linux", homeDir: "/home/alice", env: {}, channel: "dev" }, `/home/alice/.config/${KDEV}`],
    ] as Array<[Parameters<typeof resolveDefaultHostDataDir>[0], string]>) expect(resolveDefaultHostDataDir(inp)).toBe(exp);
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
    writeFile(j(ro, "sub/locked.txt"), "ro", 0o444);
    ch(j(ro, "sub"), 0o555);
    removeReadonlyTreeSync(ro);
    expect(ex(ro)).toBe(false);
    const winBase = { workspaceDir: "C:\\p", temporaryDir: "C:\\t", executable: "C:\\node.exe", protectedPaths: ["C:\\.ssh"], port: 3000 };
    expect(pol({ ...winBase, networkBackend: "basic" }).network).toMatchObject({ backend: "basic", localConnectPorts: [], localListenPorts: [] });
    for (const network of [{ offline: true }, { localConnectPorts: [5432] }]) {
      expect(() => pol({ ...winBase, networkBackend: "basic", network })).toThrow(/WFP/i);
    }
    expect(pol({ ...winBase, networkBackend: "wfp", network: { offline: true, localConnectPorts: [5432] } }).network)
      .toMatchObject({ backend: "wfp", offline: true, localConnectPorts: [5432] });
    const [basic, full, broken] = [
      ["fs", "bash", "worker-isolation-basic", "worker-wfp-setup-required"],
      ["fs", "bash", "worker-isolation", "worker-wfp-network"],
      ["fs", "bash", "worker-isolation-unavailable"],
    ];
    expect([
      iso(basic), strictIso(basic), iso(full), strictIso(full), iso(broken),
      hasWorkerIsolation(makeEnvDescriptor({ id: "w1", platform: "win32", capabilities: basic })),
      hasWorkerIsolation(makeEnvDescriptor({ id: "w2", platform: "win32", capabilities: broken })),
    ]).toEqual([true, false, true, true, false, true, false]);
    const [pNode, pRes, wIcon] = [resolvePackagedNodePath, resolvePackagedRescuePath, resolveWindowIconPath];
    expect([
      pNode("/res", "win32"), pNode("/res", "linux"), pRes("/res", "win32"), pRes("/res", "darwin"),
      wIcon(assetsDir, "darwin"), wIcon(assetsDir, "win32"), wIcon(assetsDir, "linux"),
    ]).toEqual([
      j("/res/runtime/node.exe"), j("/res/runtime/node"), j("/res/runtime/kulo-rescue.cmd"), j("/res/runtime/kulo-rescue"),
      undefined, j(assetsDir, "kulo.ico"), j(assetsDir, "kulo-icon.png"),
    ]);
    for (const [plat, dark, f, template] of [
      ["darwin", true, "kulo-trayTemplate.png", true], ["win32", true, "kulo-tray-dark.png", false], ["linux", false, "kulo-tray-light.png", false],
    ] as const) expect(resolveDesktopTrayIconChoice(assetsDir, plat, false, dark)).toEqual({ iconPath: j(assetsDir, f), template });
    const [attDir, att] = [td(), tryAttachExternalHostRuntime];
    expect([
      await att(attDir, { readToken: () => "a".repeat(64), discover: async () => ({ url: new URL("http://127.0.0.1:7799/") }) }),
      await att(attDir, { readToken: () => undefined, discover: vi.fn() }),
    ]).toEqual([{ url: "http://127.0.0.1:7799", token: "a".repeat(64) }, undefined]);
    const cliWrap = renderLinuxCliWrapper("/opt/Kulo", "Kulo");
    for (const s of ["host|hub|dev|open|join|env|chat", 'exec "$KULO_NODE" "$KULO_CLI" "$@"', 'exec "$KULO_INSTALL_DIR/Kulo" "$@"']) expect(cliWrap).toContain(s);
    expect(renderLinuxRuntimeHostWrapper()).toContain("headless-host.js");
  });
});

describe("desktop window geometry and state persistence", () => {
  it("resolves defaults, multi-monitor coordinates, disconnected relocations, and clamping", () => {
    const [small, right, left, above] = [
      disp(0, 25, 1280, 775), disp(1512, 25, 2560, 1415), disp(-1920, 0, 1920, 1080), disp(0, -1080, 1920, 1080),
    ];
    const cases: Array<[Parameters<typeof resolveWindowLaunchOptions>[0], DisplayWorkAreaLike[], Record<string, unknown>]> = [
      [undefined, [macbook], { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT, ...minDims, isMaximized: false, isFullScreen: false }],
      [undefined, [small], { width: 1280, height: 775, ...minDims, isMaximized: false, isFullScreen: false }],
      [rect(-1800, 90, 1440, 900), [left, macbook], { ...rect(-1800, 90, 1440, 900), ...minDims }],
      [rect(1800, 120, 1800, 1100, true), [macbook], { ...rect(0, 25, 1512, 957, true), ...minDims }],
      [rect(2000, 100, 1000, 700, false, true), [macbook], { ...rect(256, 154, 1000, 700, false, true), ...minDims }],
      [rect(300, 100, 1800, 1100), [macbook], { ...rect(0, 25, 1512, 957), ...minDims }],
      [rect(100, -30, 1000, 700), [macbook], box(100, 25, 1000, 700)],
      [rect(100, -200, 1000, 700), [above, macbook], box(100, -200, 1000, 700)],
      [rect(1600, 80, 1600, 1000), [macbook, right], box(1600, 80, 1600, 1000)],
    ];
    for (const [saved, displays, expected] of cases) {
      expect(resolveWindowLaunchOptions(saved, displays, displays.includes(small) ? small : macbook)).toMatchObject(expected);
    }
  });

  it("persists maximize, async fullscreen, debounced resizes, hidden/minimized states, and file guards", () => {
    vi.useFakeTimers();
    const dir = td();
    const m1 = mountWin(dir, box(66, 40, 1380, 920), { echoNormal: true });
    expect([m1.launch.isMaximized, calls(m1.win.maximize)]).toEqual([false, 0]);
    m1.act({ maximized: true }, macbook.workArea, "maximize", { flush: true, detach: true });
    expect([perm(m1.file), m1.read()]).toEqual([0o600, rect(66, 40, 1380, 920, true)]);
    const m2 = mountWin(dir, undefined, { echoNormal: true });
    expect([m2.launch, calls(m2.win.maximize)]).toEqual([{ ...rect(66, 40, 1380, 920, true), ...minDims }, 1]);
    m2.act({ maximized: false }, box(120, 80, 1100, 760), "unmaximize");
    m2.store.reveal(m2.win);
    expect([calls(m2.win.maximize), calls(m2.win.show), m2.read()]).toEqual([1, 2, rect(120, 80, 1100, 760)]);
    m2.store.detach();

    const fsDir = td();
    const [fsNorm, fsFull] = [box(100, 60, 1200, 820), box(0, 0, 1512, 982)];
    mountWin(fsDir, fsNorm).act({ fullScreen: true }, fsFull, "enter-full-screen", { n: fsNorm, flush: true, detach: true });
    const mf2 = mountWin(fsDir);
    expect(mf2.win.setFullScreen).toHaveBeenCalledWith(true);
    mf2.act(undefined, fsFull, ["resize", "move", "unmaximize"]);
    adv(400);
    mf2.store.flush();
    expect(mf2.read()).toEqual(rect(100, 60, 1200, 820, false, true));
    mf2.act({ fullScreen: true }, undefined, "enter-full-screen");
    mf2.act({ fullScreen: false }, fsNorm, "leave-full-screen", { detach: true });
    expect(mf2.read()).toEqual(rect(100, 60, 1200, 820));

    const db = mountWin(td(), box(66, 40, 1380, 920), { debounceMs: 250 });
    db.act(undefined, box(20, 25, 1400, 900), "resize");
    adv(100);
    expect(ex(db.file)).toBe(false);
    db.act(undefined, macbook.workArea, ["move", "resize"]);
    adv(250);
    expect(db.read()).toEqual(rect(0, 25, 1512, 957));
    db.act(undefined, box(200, 120, 980, 700), "resize", { flush: true, detach: true });
    expect(db.read()).toEqual(rect(200, 120, 980, 700));

    const hDir = td();
    const hNorm = box(80, 50, 1300, 860);
    const mh = mountWin(hDir, hNorm);
    mh.act({ maximized: true }, macbook.workArea, ["maximize", "close"], { n: hNorm });
    mh.act({ visible: false, maximized: false }, box(0, 0, 400, 560), [], { flush: true });
    expect(mh.read()).toEqual(rect(80, 50, 1300, 860, true));
    mh.act({ visible: true, minimized: true }, box(-32000, -32000, 160, 28), [], { flush: true, detach: true });
    expect(mh.read()).toEqual(rect(80, 50, 1300, 860, true));
    const ab = mountWin(hDir, hNorm, { reveal: false });
    ab.act(undefined, undefined, "resize", { flush: true, detach: true });
    expect([ab.read(), ab.win.listenerCount("resize"), ab.win.listenerCount("close")]).toEqual([rect(80, 50, 1300, 860, true), 0, 0]);

    const cDir = td();
    const cFile = j(cDir, DESKTOP_WINDOW_STATE_FILENAME);
    const bs = { formatVersion: 1, width: 1200, height: 800, isMaximized: false, isFullScreen: false };
    for (const bad of [
      "{broken", "[]",
      ...[{ ...bs, formatVersion: 2 }, { ...bs, x: 100 }, { ...bs, width: 0 }, { ...bs, isMaximized: "yes" }, { ...bs, extra: 1 }].map((v) => JSON.stringify(v)),
    ]) {
      writeFile(cFile, bad, 0o600);
      expect(() => readDesktopWindowStateFile(cFile)).toThrow();
    }
    const logs: string[] = [];
    expect([createDesktopWindowStateStore({ dataDir: cDir, onLog: (m) => logs.push(m) }).get(), logs.length]).toEqual([undefined, 1]);
    const valid = { formatVersion: 1, ...rect(50, 50, 1000, 700) };
    const sym = mkSymJson(DESKTOP_WINDOW_STATE_FILENAME, valid);
    expect(() => readDesktopWindowStateFile(sym.link)).toThrow();
    expect(() => writeDesktopWindowStateFile(sym.link, rect(100, 100, 1200, 800, true))).toThrow("不可用");
    expect(readJson(sym.out)).toEqual(valid);
    withRoDir((roDir) => {
      const wLogs: string[] = [];
      const ro = mountWin(roDir, box(100, 60, 1200, 800), { onLog: (m) => wLogs.push(m) });
      expect(() => ro.store.flush()).not.toThrow();
      expect(wLogs.some((l) => l.includes("保存窗口状态失败"))).toBe(true);
      ro.store.detach();
    });
  });
});

describe("desktop preferences, tray, menus, close controller, notifications, and intent queue", () => {
  it("persists preferences, migrates legacy format, guards invalid/symlink/ro, and enforces IPC auth", async () => {
    const [PF, DP] = [DESKTOP_PREFERENCES_FILENAME, DEFAULT_DESKTOP_PREFERENCES];
    const mkP = (dataDir: string, extra = {}) => createDesktopPreferencesStore({ dataDir, ...extra });
    const bg = (backgroundRunning: boolean, notifications?: Record<string, unknown>) =>
      ({ backgroundRunning, ...(notifications ? { notifications } : {}) });
    const pref = (b: boolean, enabled: boolean, sound: boolean, badge: boolean) => bg(b, { enabled, sound, badge });
    const [dir, onChange] = [td(), vi.fn()];
    const store = mkP(dir, { onChange });
    expect([store.get(), store.update(bg(false))]).toEqual([DP, pref(false, true, false, true)]);
    expect(onChange).toHaveBeenCalledWith(pref(false, true, false, true));
    expect(store.update({ notifications: { sound: true, badge: false } })).toEqual(pref(false, true, true, false));
    const file = j(dir, PF);
    const p3 = pref(true, false, true, false);
    expect([perm(file), mkP(dir).update(bg(true, { enabled: false })), readDesktopPreferencesFile(file)]).toEqual([0o600, p3, p3]);
    const leg = j(td(), PF);
    writeJson(leg, { formatVersion: 1, ...bg(false) }, 0o600);
    expect(readDesktopPreferencesFile(leg)).toEqual(bg(false, { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES }));

    const [badDir, badChange] = [td(), vi.fn()];
    const badStore = mkP(badDir, { onChange: badChange });
    for (const v of [
      null, undefined, [], {}, { backgroundRunning: "true" }, { backgroundRunning: 1 }, { unknown: true },
      { ...bg(false), extra: 1 }, { notifications: null }, { notifications: {} },
      { notifications: { enabled: "yes" } }, { notifications: { sound: 1 } }, { notifications: { badge: true, extra: false } },
    ]) expect(() => badStore.update(v)).toThrow();
    expect([calls(badChange), ex(j(badDir, PF))]).toEqual([0, false]);
    writeFile(j(badDir, PF), "{broken", 0o600);
    const logs: string[] = [];
    expect([mkP(badDir, { onLog: (m: string) => logs.push(m) }).get(), logs.length]).toEqual([DP, 1]);
    const sym = mkSymJson(PF, { formatVersion: 1, ...bg(false) });
    expect(() => readDesktopPreferencesFile(sym.link)).toThrow();
    expect(() => writeDesktopPreferencesFile(sym.link, DP)).toThrow("不可用");
    expect(readJson<{ backgroundRunning: boolean }>(sym.out).backgroundRunning).toBe(false);
    withRoDir((roDir) => {
      const ro = mkP(roDir);
      expect(() => ro.update(bg(false))).toThrow("无法保存桌面偏好设置");
      expect(ro.get().backgroundRunning).toBe(true);
    });

    const origin = "http://127.0.0.1:7799";
    const mf = { origin };
    const owner = { isDestroyed: vi.fn(() => false), webContents: { mainFrame: mf, isDestroyed: vi.fn(() => false) } };
    const ev = { sender: owner.webContents, senderFrame: mf } as unknown as IpcMainInvokeEvent;
    const map = new Map<string, (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown>();
    let curOwner: typeof owner | undefined = owner;
    let curOrigin: string | undefined = origin;
    configureDesktopPreferenceHandlers({
      ipc: { handle: (ch: string, fn: (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown) => map.set(ch, fn) } as Pick<IpcMain, "handle">,
      preferences: mkP(td()), owner: () => curOwner, rendererOrigin: () => curOrigin,
    });
    const inv = (ch: string, s = ev, ...a: unknown[]) => Promise.resolve().then(() => map.get(ch)!(s, ...a));
    const { get, set } = DESKTOP_PREFERENCES_CHANNELS;
    await expect(inv(get)).resolves.toEqual(DP);
    await expect(inv(set, ev, bg(false, { sound: true }))).resolves.toEqual(pref(false, true, true, true));
    for (const [ch, args] of [[get, ["extra"]], [set, []], [set, [bg(true), "extra"]]] as const) {
      await rej(inv(ch, ev, ...args), "参数无效");
    }
    for (const bad of [{ sender: {}, senderFrame: mf }, { sender: owner.webContents, senderFrame: { origin } }, { sender: owner.webContents, senderFrame: null }]) {
      await rej(inv(get, bad as unknown as IpcMainInvokeEvent), "无法从此页面");
      await rej(inv(set, bad as unknown as IpcMainInvokeEvent, bg(true)), "无法从此页面");
    }
    curOrigin = undefined;
    await rej(inv(get), "无法从此页面");
    curOrigin = origin;
    curOwner = undefined;
    await rej(inv(set, ev, bg(true)), "无法从此页面");
  });

  it("manages tray lifecycle, cross-platform theme refresh, template icons, and shipped assets", () => {
    const mkTray = () => {
      let destroyed = false;
      const clicks: Array<() => void> = [];
      return {
        setToolTip: vi.fn(), setContextMenu: vi.fn(), setImage: vi.fn(),
        on: vi.fn((_e: "click", fn: () => void) => clicks.push(fn)),
        destroy: vi.fn(() => (destroyed = true)),
        isDestroyed: () => destroyed,
        emitClick: () => clicks.forEach((fn) => fn()),
      } satisfies ManagedTray & { emitClick: () => void };
    };
    const cbs = { onFocusWindow: vi.fn(), onNewTopic: vi.fn(), onOpenSettings: vi.fn(), onQuit: vi.fn() };
    const devMenu = createDesktopTrayMenuTemplate({ appName: KDEV, ...cbs });
    expect(devMenu.map((i) => i.label ?? i.type)).toEqual([`显示 ${KDEV}`, "新建话题", "设置…", "separator", `退出 ${KDEV}`]);
    for (const item of devMenu) clickMenu(item);
    expect([cbs.onFocusWindow, cbs.onNewTopic, cbs.onOpenSettings, cbs.onQuit].map(calls)).toEqual([1, 1, 1, 1]);
    expect(createDesktopTrayMenuTemplate({ appName: "Kulo", ...cbs }).map((i) => i.label ?? i.type))
      .toEqual(["显示 Kulo", "新建话题", "设置…", "separator", "退出 Kulo"]);
    const trays: ReturnType<typeof mkTray>[] = [];
    let dark = false;
    const ctrl = createDesktopTrayController({
      appName: KDEV, platform: "darwin",
      createTray: () => {
        const t = mkTray();
        trays.push(t);
        return t;
      },
      resolveIcon: (b) => (b ? (dark ? "badge-dark" : "badge-light") : "template"),
      buildMenu: (template: MenuItemConstructorOptions[]) => ({ template }),
      ...cbs,
    });
    ctrl.sync(true);
    const t0 = trays[0]!;
    const traySt = () => [lastArg(t0.setImage), lastArg(t0.setToolTip)];
    expect([ctrl.isActive(), calls(t0.on), ...traySt()]).toEqual([true, 0, "template", KDEV]);
    ctrl.setBadge(3);
    expect(traySt()).toEqual(["badge-light", `${KDEV} · 3 条未读`]);
    dark = true;
    ctrl.refreshTheme();
    expect(lastArg(t0.setImage)).toBe("badge-dark");
    ctrl.setBadge(120);
    expect(lastArg(t0.setToolTip)).toBe(`${KDEV} · 99+ 条未读`);
    ctrl.setBadge(0);
    expect(lastArg(t0.setImage)).toBe("template");
    ctrl.sync(true);
    ctrl.sync(false);
    ctrl.sync(true);
    ctrl.dispose();
    ctrl.sync(true);
    expect([calls(t0.setContextMenu), calls(t0.destroy), trays.length, ctrl.isActive()]).toEqual([2, 1, 2, false]);

    let wDark = false;
    const [wTray, wFocus] = [mkTray(), vi.fn()];
    const wCtrl = createDesktopTrayController({
      appName: "Kulo", platform: "win32", createTray: () => wTray,
      resolveIcon: (b) => `${b ? "badge" : "plain"}-${wDark ? "dark" : "light"}`,
      buildMenu: (t) => t, onFocusWindow: wFocus, onNewTopic: vi.fn(), onOpenSettings: vi.fn(), onQuit: vi.fn(),
    });
    wCtrl.sync(true);
    expect(lastArg(wTray.setImage)).toBe("plain-light");
    wDark = true;
    wCtrl.refreshTheme();
    expect(lastArg(wTray.setImage)).toBe("plain-dark");
    wTray.emitClick();
    expect(wFocus).toHaveBeenCalledOnce();
    wCtrl.dispose();

    for (const [plat, opts, expected] of [
      ["darwin", undefined, [[true]]], ["darwin", { template: false }, [[false]]], ["win32", undefined, []],
    ] as const) {
      const img = { isEmpty: () => false, setTemplateImage: vi.fn() };
      expect(loadDesktopTrayIcon("/t.png", () => img, plat, opts)).toBe(img);
      expect(img.setTemplateImage.mock.calls).toEqual(expected);
    }
    expect(() => loadDesktopTrayIcon("/x.png", () => ({ isEmpty: () => true, setTemplateImage: vi.fn() }), "darwin"))
      .toThrow("无法加载任务栏常驻图标");
    const ico = fs.readFileSync(j(assetsDir, "kulo.ico"));
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 7]);
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const base of ["kulo-trayTemplate", "kulo-tray-badge-light", "kulo-tray-badge-dark", "kulo-tray-light", "kulo-tray-dark"]) {
      for (const [suf, sz] of [["", 22], ["@2x", 44]] as const) {
        const b = fs.readFileSync(j(assetsDir, `${base}${suf}.png`));
        expect([b.subarray(0, 8).equals(sig), b.readUInt32BE(16), b.readUInt32BE(20)]).toEqual([true, sz, sz]);
      }
    }
  });

  it("builds app/context menus, manages close lifecycle, and wires shell.ts theme/intent sync", () => {
    const cmds: DesktopAppCommand[] = [];
    const reload = vi.fn();
    const menuOf = (appName: string) => createDesktopMenuTemplate({
      appName, platform: "darwin", showUseInstalled: false,
      onFocusWindow: vi.fn(), onOpenDataDir: vi.fn(), onOpenLog: vi.fn(),
      onRestartServices: vi.fn(), onUseInstalled: vi.fn(), onCopyRepair: vi.fn(),
      onReload: reload, onCommand: (c) => cmds.push(c),
    }).flatMap((s) => (Array.isArray(s.submenu) ? s.submenu : []));
    const items = menuOf(KDEV);
    expect([items.some((i) => i.label === `显示 ${KDEV}`), items.some((i) => i.label === "显示 Kulo")]).toEqual([true, false]);
    for (const [role, label] of [
      ["about", `关于 ${KDEV}`], ["hide", `隐藏 ${KDEV}`], ["quit", `退出 ${KDEV}`],
      ["close", "关闭窗口"], ["pasteAndMatchStyle", "粘贴并匹配样式"], ["minimize", "最小化"],
    ] as const) expect(items.some((i) => i.role === role && i.label === label)).toBe(true);
    expect(items.some((i) => i.role === "zoomIn" && i.accelerator === "CmdOrCtrl+=")).toBe(true);
    const relItems = menuOf("Kulo");
    expect(relItems.some((i) => i.label === "显示 Kulo") && relItems.some((i) => i.role === "quit" && i.label === "退出 Kulo")).toBe(true);
    const byAcc = new Map(items.filter((i) => i.accelerator).map((i) => [i.accelerator!, i]));
    for (const [acc, expected] of [
      ["CmdOrCtrl+,", "open-settings"], ["CmdOrCtrl+N", "new-topic"], ["CmdOrCtrl+S", "save-active"],
      ["CmdOrCtrl+F", "find-in-conversation"], ["CmdOrCtrl+K", "search-conversations"],
      ["CmdOrCtrl+\\", "toggle-left-panel"], ["CmdOrCtrl+Shift+\\", "toggle-right-panel"],
      ["CmdOrCtrl+1", "open-main-chat"], ["CmdOrCtrl+.", "stop-generation"], ["CmdOrCtrl+Shift+C", "copy-last-reply"],
    ] as const) {
      clickMenu(byAcc.get(acc));
      expect(cmds.at(-1)).toBe(expected);
    }
    byAcc.get("CmdOrCtrl+R")!.click?.({} as never, { webContents: { reload: vi.fn() } } as never, {} as never);
    expect(reload).toHaveBeenCalledOnce();
    const [isCmd, rev] = [isDesktopAppCommand, shouldRevealWindowForCommand];
    for (const c of DESKTOP_APP_COMMANDS) expect(isCmd(c)).toBe(true);
    expect([isCmd("arbitrary-ipc"), isCmd("focus-composer"), rev("new-topic"), rev("open-settings"), rev("save-active")])
      .toEqual([false, false, true, true, false]);

    const {
      handleClose: hClose, handleLeaveFullScreen: hLeave,
      handleWillPreventUnload: hUnload, handleFocusOrActivate: hFocus, requestReload: reqRel,
    } = createMainWindowCloseController();
    let fullScreen = false;
    const win = {
      isDestroyed: () => false, isFullScreen: () => fullScreen,
      setFullScreen: vi.fn((f: boolean) => (fullScreen = f)),
      hide: vi.fn(), webContents: { reload: vi.fn() },
    };
    const ev = () => ({ preventDefault: vi.fn() });
    const evs = Array.from({ length: 8 }, ev);
    const [e1, eQ, uHide, uCanc, uOk, eNoBg, uNo, uYes] = evs;
    const [cRel, cCloseNo] = [vi.fn(() => false), vi.fn(() => false)];
    hClose(e1!, win, false);
    fullScreen = true;
    hClose(ev(), win, false);
    hLeave(win, false);
    fullScreen = true;
    hClose(ev(), win, false);
    hFocus();
    hLeave(win, false);
    hClose(eQ!, win, true);
    hUnload(uHide!, false, cRel);
    reqRel(win);
    hUnload(uCanc!, false, () => false);
    reqRel(win);
    hUnload(uOk!, false, () => true);
    fullScreen = false;
    hClose(eNoBg!, win, false, false);
    hUnload(uNo!, false, cRel, false, cCloseNo);
    hUnload(uYes!, false, cRel, false, () => true);
    expect([
      ...evs.map((e) => calls(e.preventDefault)),
      win.setFullScreen.mock.calls[0]?.[0], calls(win.hide), calls(cRel), calls(cCloseNo),
    ]).toEqual([1, 0, 1, 0, 1, 0, 0, 1, false, 2, 0, 1]);

    const ctx = createDesktopContextMenuTemplate;
    const [onPaste, onSpell, onLink] = [vi.fn(), vi.fn(), vi.fn()];
    const ed = ctx(
      {
        isEditable: true, selectionText: "helo", misspelledWord: "helo", dictionarySuggestions: ["hello", "help"],
        editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: false, canDelete: true, canSelectAll: true, canEditRichly: true },
      },
      { hasClipboardContent: true, onPaste, onReplaceMisspelling: onSpell },
    );
    expect(ed.map((i) => i.label).filter(Boolean)).toEqual(["hello", "help", "撤销", "重做", "剪切", "复制", "粘贴", "粘贴并匹配样式", "删除", "全选"]);
    clickMenu(ed.find((i) => i.label === "hello"));
    clickMenu(ed.find((i) => i.label === "粘贴"));
    expect([onSpell.mock.calls, calls(onPaste)]).toEqual([[["hello"]], 1]);
    expect(ctx({ isEditable: true, selectionText: "", editFlags: { canPaste: false, canSelectAll: false } }).find((i) => i.label === "粘贴"))
      .toMatchObject({ role: "paste", label: "粘贴", enabled: false });
    const sel = ctx({ isEditable: false, selectionText: "选中文字", editFlags: { canCopy: true } }, { copyLinkUrl: "https://example.com/docs", onCopyLink: onLink });
    expect(sel.map((i) => i.label)).toEqual(["复制", "复制链接"]);
    clickMenu(sel[1]);
    expect([onLink.mock.calls, ctx({ isEditable: false, selectionText: "   " })]).toEqual([[["https://example.com/docs"]], []]);
    const shellSrc = rf(urlPath("../packages/desktop/src/shell.ts"));
    expect(shellSrc).toContain("backgroundColor: resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors)");
    expect(shellSrc).toMatch(/nativeTheme\.on\("updated",\s*\(\)\s*=>\s*\{[\s\S]*?trayController\.refreshTheme\(\)[\s\S]*?window\.setBackgroundColor\(resolveWindowBackgroundColor\(nativeTheme\.shouldUseDarkColors\)\)[\s\S]*?\}\)/);
    expect((shellSrc.match(/flushPendingBootIntent\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect([shellSrc.includes("bootIntentQueue.clear()"), shellSrc.includes("focus-composer")]).toEqual([true, false]);
  });

  it("handles notification rules/coalescing/soundOverride, Dock badges, and boot intent queue", () => {
    vi.useFakeTimers();
    const norm = normalizeDesktopNotificationPayload;
    const np = (title: string, body?: string, extra: Record<string, unknown> = {}) =>
      ({ title, ...(body ? { body } : {}), ...extra });
    expect([
      norm(null), norm({ title: "   " }),
      norm(np("回复\n完成\t!", "整理\r\n文件", { topicId: "topic_1", eventId: "evt-1", dedupeKey: "topic:topic_1", force: true, soundOverride: true })),
      norm(np("Done", undefined, { topicId: "../bad", eventId: "bad id" })),
    ]).toEqual([
      null, null,
      np("回复 完成 !", "整理 文件", { topicId: "topic_1", eventId: "evt-1", dedupeKey: "topic:topic_1", force: true, soundOverride: true }),
      { title: "Done" },
    ]);
    let [focused, enabled, clock] = [true, true, 10_000];
    const mkNotif = (coalesceMs: number, sound: boolean, onFocusWindow = vi.fn()) => {
      const shown: Array<{ title: string; body?: string; silent: boolean; click: () => void }> = [];
      const mgr = createDesktopNotifications({
        isSupported: () => true, isWindowFocused: () => focused, getPreferences: () => ({ enabled, sound }),
        coalesceMs, soundCooldownMs: 3_000, now: () => clock,
        showNotification: (p, click) => shown.push({ title: p.title, body: p.body, silent: p.silent, click }),
        onFocusWindow,
      });
      return { shown, mgr, onFocusWindow };
    };
    const { shown, mgr: n1, onFocusWindow } = mkNotif(0, false);
    for (const [f, e, dt, payload, ret, exp] of [
      [true, true, 0, np("回复", "主会话", { topicId: "t1" }), false, undefined],
      [true, false, 0, np("测试通知", "就绪", { force: true }), true, { title: "测试通知", silent: true }],
      [false, false, 0, np("回复", undefined, { topicId: "t1" }), false, undefined],
      [false, true, 0, np("回复", "主会话", { topicId: "t1", eventId: "e-1" }), true, undefined],
      [false, true, 0, np("回复", "主会话", { topicId: "t1", eventId: "e-1" }), false, undefined],
      [false, true, 0, np("Kulo", "紧急", { topicId: "root", eventId: "w-1", soundOverride: true }), true, { silent: false }],
      [false, true, 0, np("Kulo", "紧急2", { topicId: "root", eventId: "w-2", soundOverride: true }), true, { silent: true }],
      [false, false, 5_000, np("Kulo", "关闭", { eventId: "w-3", soundOverride: true }), false, undefined],
      [true, false, 0, np("Kulo", "告警", { eventId: "c-1", force: true, soundOverride: true }), true, { silent: false }],
    ] as const) {
      [focused, enabled] = [f, e];
      clock += dt;
      expect(n1.notify(payload)).toBe(ret);
      if (exp) expect(shown.at(-1)).toMatchObject(exp);
    }
    shown[1]!.click();
    expect(onFocusWindow).toHaveBeenCalledWith("t1");
    n1.dispose();

    [focused, enabled] = [false, true];
    const { shown: coal, mgr: n2 } = mkNotif(1_000, true);
    const ded = (title: string, body: string, topicId: string, eventId: string) =>
      np(title, body, { topicId, eventId, dedupeKey: `topic:${topicId}` });
    n2.notify(ded("回复", "A", "t1", "e1"));
    adv(400);
    n2.notify(ded("确认", "A·cmd", "t1", "e2"));
    expect(coal).toHaveLength(0);
    clock += 1_400;
    adv(1_000);
    expect(coal[0]).toMatchObject({ title: "确认", body: "A·cmd", silent: false });
    for (const [dt, p, silent] of [
      [1_000, ded("回复", "B", "t2", "e3"), true], [3_500, ded("回复", "C", "t3", "e4"), false],
    ] as const) {
      clock += dt;
      n2.notify(p);
      adv(1_000);
      expect(coal.at(-1)).toMatchObject({ title: p.title, body: p.body, silent });
    }
    n2.dispose();

    expect([0, 3, 12.8, true, false, -1, Number.NaN, "3"].map(normalizeDesktopBadgeCount)).toEqual([0, 3, 12, 1, 0, null, null, null]);
    expect([0, -5, 1, 99, 100].map(formatDockBadgeText)).toEqual(["", "", "1", "99", "99+"]);
    const q = createDesktopIntentQueue();
    const out: DesktopBootIntent[] = [];
    const nOpen = (topicId: string) => ({ type: "notification-open" as const, topicId });
    const nCmd = (command: DesktopAppCommand) => ({ type: "command" as const, command });
    const rev = shouldRevealWindowForCommand;
    expect([q.hasPending(), q.peek(), q.flush((i) => out.push(i))]).toEqual([false, undefined, false]);
    const rawIntent = nOpen("  topic_safe  ");
    expect(q.enqueue(rawIntent)).toBe(true);
    rawIntent.topicId = "mutated";
    const peeked = q.peek();
    if (peeked?.type === "notification-open") peeked.topicId = "tampered";
    for (const bad of [
      nOpen(""), nOpen("   "), nOpen("../escape"), { type: "command", command: "focus-composer" },
    ] as unknown as DesktopBootIntent[]) expect(q.enqueue(bad)).toBe(false);
    expect([q.peek(), q.flush((i) => out.push(i)), q.flush((i) => out.push(i)), out])
      .toEqual([nOpen("topic_safe"), true, false, [nOpen("topic_safe")]]);
    for (let i = 0; i < 25; i++) expect(q.enqueue(nOpen(`topic_${i}`))).toBe(true);
    expect(q.enqueue(nCmd("open-settings"))).toBe(true);
    const failFn = vi.fn(() => {
      throw new Error("renderer crashed");
    });
    expect(() => q.flush(failFn)).toThrow("renderer crashed");
    expect([q.hasPending(), q.flush(failFn)]).toEqual([false, false]);
    q.enqueue(nCmd("new-topic"));
    q.clear();
    expect(q.hasPending()).toBe(false);
    if (rev("new-topic")) q.enqueue(nCmd("new-topic"));
    if (rev("save-active")) q.enqueue(nCmd("save-active"));
    q.enqueue(nOpen("topic_urgent"));
    const cold: DesktopBootIntent[] = [];
    q.flush((i) => cold.push(i));
    expect(cold).toEqual([nOpen("topic_urgent")]);
  });
});
