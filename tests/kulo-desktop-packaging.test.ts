import fs from "node:fs";
import fsp from "node:fs/promises";
import http, { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile, fork } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { IpcMain, IpcMainInvokeEvent, MenuItemConstructorOptions } from "electron";
import ts from "@typescript/typescript6";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ensureHostRuntimeToken, HUB_STATE_LOCK_FILES, KULO_RUNTIME_INSTANCE_FILES, preserveWindowsCoreEnv,
  readExistingHostRuntimeToken, readHostRuntimePort, renderPeerInstaller, resolveDefaultHostDataDir,
  resolveKuloHostLayout, resolveSystemTarExecutable, saveHostRuntimePort, savePeerConfig,
} from "@kulo/env";
import { startKuloHubServer } from "@kulo/hub";
import { HTML_ARTIFACT_BROWSER_CSP, HTML_DIAGRAM_BROWSER_CSP } from "@kulo/protocol";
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
import { startNodeService, type NodeService } from "../packages/desktop/src/child-service.js";
import {
  desktopContentSecurityPolicy, desktopWindowChrome, externalHttpUrl, hasDevelopmentModeArgs, localHttpOrigin,
  parseDevelopmentMode, resolveDesktopAppIdentity, resolveDesktopTrayIconChoice, resolvePackagedNodePath,
  resolvePackagedRescuePath, resolveWindowIconPath, shouldAuthorizeDesktopRequest,
} from "../packages/desktop/src/desktop-config.js";
import {
  createDesktopIntentQueue, tryAttachExternalHostRuntime, type DesktopBootIntent,
} from "../packages/desktop/src/shell-lifecycle.js";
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
  configureDesktopDirectoryPickerHandlers, createDesktopDirectoryPicker, DESKTOP_PICK_DIRECTORY_CHANNEL,
} from "../packages/desktop/src/directory-picker.js";
import {
  createDesktopFileActions, isTrustedFileActionSender, type DesktopFileConnection,
} from "../packages/desktop/src/file-actions.js";
import {
  createDesktopNotificationPermission, createDesktopNotifications, formatDockBadgeText, normalizeDesktopBadgeCount, normalizeDesktopNotificationPayload,
} from "../packages/desktop/src/notifications.js";
import { createRuntimeShutdown } from "../packages/desktop/src/runtime.js";
import {
  buildRuntimeEnvironment, loadDesktopRuntimeOptions, prepareDesktopRuntime,
  readDesktopRuntimePort, resolveDesktopRuntimePaths, saveDesktopRuntimePort,
} from "../packages/desktop/src/runtime-config.js";
import { configureDesktopUiFailureHandler, type DesktopUiFailureContents } from "../packages/desktop/src/ui-failure.js";
import {
  createDesktopWindowStateStore, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, DESKTOP_WINDOW_STATE_FILENAME,
  MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, readDesktopWindowStateFile, resolveWindowLaunchOptions,
  writeDesktopWindowStateFile, type DisplayWorkAreaLike, type ManagedWindowForState, type WindowRect,
  type WindowStateEventName,
} from "../packages/desktop/src/window-state.js";
import {
  APP_ID, APP_NAME, assertBundledPiImagesWasm, assertBundledQuickJS, assertClosedLinks, classifyMachOFile,
  DEFAULT_APPLE_NOTARY_PROFILE, finalizePackagedRelease, MAC_APP_ENTITLEMENTS_PATH, MAC_RUNTIME_ENTITLEMENTS_PATH,
  materializeWindowsNodeModules, notarizeMacArtifact, parseCodeSigningIdentities, prepareAgentClis, prepareMacAgentClis,
  prepareRecoveryRuntime, preserveConnectorBroker, renderLinuxCliWrapper, renderLinuxRuntimeHostWrapper, repairDeployedSelfLink,
  resolveAppleNotaryAuth, resolveEffectiveAppleNotaryAuth, resolveTarget, resolveMacSignIdentity, runPackagedSmokeTest,
  signMacAppBundle, verifyRecoveryCleanupRuntime, withPreservedWorkspaceState,
} from "../packages/desktop/scripts/package.mjs";
import {
  patchMacAppBundleUuids, patchMachOUuidBuffer, patchMachOUuidFile, readMachOUuidsFromBuffer,
} from "../packages/desktop/scripts/macho-uuid.mjs";
import { makeEnvDescriptor, makePeerConfig } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubApiClient, createHubFixture, type HubApiClient } from "./helpers/hub-harness.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import {
  createDeferred, makeExecutable, readJson, registerCleanup, useTempDir,
  waitFor, writeFile, writeJson, writeTree,
} from "./helpers/temp-env.js";

const execFileAsync = promisify(execFile);
const j = path.join;
const [ex, ln, ch, rm] = [fs.existsSync, fs.symlinkSync, fs.chmodSync, fs.rmSync];
const [DEV_ID, REL_ID, KDEV] = ["io.kulo.desktop.alt", "io.kulo.desktop", "Kulo Custom"];
const urlPath = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const desktopRoot = urlPath("../packages/desktop/").replace(/\/$/, "");
const assetsDir = urlPath("../packages/desktop/assets");
const nativeIt = process.platform === "darwin" ? it : it.skip;
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const td = (p: boolean | string = true, opts?: Parameters<typeof useTempDir>[1]) =>
  typeof p === "boolean" ? useTempDir("kulo-pkg-", { autoCleanup: p }) : useTempDir(p, opts);
const md = (p: string) => fs.mkdirSync(p, { recursive: true });
const rf = (p: string) => fs.readFileSync(p, "utf8");
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const rej = (p: unknown, m?: string | RegExp) => (m ? expect(p).rejects.toThrow(m) : expect(p).rejects.toThrow());
const rejO = (p: unknown, o: object) => expect(p).rejects.toMatchObject(o);
const thr = (fn: () => unknown, m?: string | RegExp) => (m ? expect(fn).toThrow(m) : expect(fn).toThrow());
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const oc = (o: object) => expect.objectContaining(o);
const has = (s: string | readonly unknown[], p: unknown) => expect(s).toContain(p);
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
function mkIpc(origin: string) {
  const map = new Map<string, (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown>();
  const mf = { origin };
  const wc = { mainFrame: mf, isDestroyed: vi.fn(() => false) };
  const owner = { isDestroyed: vi.fn(() => false), webContents: wc };
  const ev = { sender: wc, senderFrame: mf } as unknown as IpcMainInvokeEvent;
  const ipc = { handle: (ch: string, fn: (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown) => map.set(ch, fn) } as Pick<IpcMain, "handle">;
  const inv = (ch: string, s = ev, ...a: unknown[]) => Promise.resolve().then(() => map.get(ch)!(s, ...a));
  return { map, mf, wc, owner, ev, ipc, inv };
}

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
    expect(before).not.toHaveProperty("storageFormat");
    for (const sealed of [fin, full, readReleaseIdentity(app)]) {
      expect(sealed).toMatchObject({ storageFormat: "protected-sqlite-v1" });
    }
    eq([
      fin.id !== before.id, full.id, readReleaseIdentity(app).id,
      full.files.find((e) => e.path === "package.json")?.sha256,
      perm(j(app, "kulo-release.json")), perm(j(app, "kulo-release.identity.json")),
      readJson(j(runtime, "bundle.json")),
    ], [true, fin.id, fin.id, sha256(fs.readFileSync(pkgFile)), 0o644, 0o644, { ...bundle, releaseId: fin.id }]);
    is(await verifyRelease(app, full, { full: true }), undefined);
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
    eq([meta, perm(bin), rf(j(f.runtime, "node"))],
      [{ formatVersion: 1, file: "macos-worker-cleanup", sha256: sha256(fs.readFileSync(bin)) }, 0o500, "existing-node-runtime"]);
    rm(j(f.app, "node_modules"), { recursive: true });
    is(await verifyRecoveryCleanupRuntime(f.recDir), undefined);
    ch(bin, 0o700);
    fs.appendFileSync(bin, Buffer.from([0]));
    ch(bin, 0o500);
    await rej(verifyRecoveryCleanupRuntime(f.recDir), "摘要");
    ch(metaFile, 0o600);
    writeJson(metaFile, { ...meta, file: "../macos-worker-cleanup" });
    await rej(verifyRecoveryCleanupRuntime(f.recDir), "清单无效");
    const missing = mkRt();
    rm(missing.bin);
    await rejO(prepareRecoveryRuntime(missing.app, missing.runtime), { code: "ENOENT" });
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
      return { root, source, srcN, baseN, payN, wr, out, run: (o: Record<string, unknown> = opts) => preserveConnectorBroker(payload, o) };
    };
    const f1 = brokerFx();
    f1.wr(f1.baseN, "trusted-base");
    writeFile(j(f1.payN, "kulo-native-applications"), "new");
    writeTree(f1.baseN, { "kulo-native-applications": "old", "unrelated-native": "ignored" });
    await f1.run();
    eq([rf(f1.out), perm(f1.out), fs.readdirSync(f1.payN).sort()],
      ["trusted-base", 0o751, [file, "kulo-native-applications"].sort()]);
    const f2 = brokerFx();
    f2.wr(f2.srcN, "source-built", 0o750);
    f2.wr(f2.baseN, "older-base");
    await f2.run();
    eq([rf(f2.out), perm(f2.out)], ["source-built", 0o750]);
    f2.wr(f2.payN, "deployed", 0o700);
    f2.wr(f2.srcN, "other");
    await f2.run();
    eq([rf(f2.out), perm(f2.out)], ["deployed", 0o700]);
    const fOpt = brokerFx();
    await fOpt.run({ workspaceRoot: fOpt.source });
    await fOpt.run();
    eq(fs.readdirSync(fOpt.payN), []);
    for (const loc of ["srcN", "baseN", "payN"] as const) {
      const f = brokerFx();
      const out = j(f.root, "out");
      writeFile(out, "outside", 0o751);
      ln(out, j(f[loc], file));
      await rej(f.run(), "可执行的普通文件");
      is(rf(out), "outside");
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
    is(await fStr.run(sOpts), undefined);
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
      eq([bin, perm(path.resolve(dir, bin)) & 0o111], [`./bin/${name}-darwin-${process.arch}`, 0o111]);
    }
    eq([rf(j(mac.dk, "bin/agent-desktop-macos-helper")), await assertClosedLinks(mac.root)], ["helper-bin", undefined]);
    const macBad = mkCli("darwin", process.arch);
    rm(macBad.helper);
    await rejO(prepareMacAgentClis(macBad.root), { code: "ENOENT" });
    const lin = mkCli("linux", "x64");
    await prepareAgentClis(lin.root, { platform: "linux", arch: "x64" });
    eq([
      rf(j(lin.dk, "bin/agent-desktop-linux-clipboard-owner")),
      readJson<{ bin: Record<string, string> }>(lin.dk, "package.json").bin["agent-desktop"],
    ], ["helper-bin", "./bin/agent-desktop-linux-x64"]);

    const selfRel = "node_modules/.pnpm/node_modules/@kulo/desktop";
    const [stage, other, badStage] = [td(), td(), td()];
    const self = j(stage, selfRel);
    md(path.dirname(self));
    ln(path.relative(path.dirname(self), desktopRoot), self, "dir");
    await repairDeployedSelfLink(stage);
    eq([fs.realpathSync(self), await assertClosedLinks(stage), await repairDeployedSelfLink(stage)],
      [fs.realpathSync(stage), undefined, undefined]);
    md(path.dirname(j(badStage, selfRel)));
    ln(other, j(badStage, selfRel), "dir");
    await rej(repairDeployedSelfLink(badStage), "未知位置");
    ln("missing", j(stage, "broken"));
    await rejO(assertClosedLinks(stage), { code: "ENOENT" });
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
    eq([ex(j(win, selfRel)), stat.isDirectory() && !stat.isSymbolicLink(), rf(j(win, "node_modules/demo/index.js")).includes("ok = 1")],
      [false, true, true]);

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
    is(await withPreservedWorkspaceState(w1.root, async () => {
      w1.upd({ settings: prod });
      return "deployed";
    }), "deployed");
    is(rf(w1.cache), w1.orig);
    await rej(withPreservedWorkspaceState(w1.root, async () => {
      w1.upd({ settings: { ...w1.st.settings, production: true } });
      throw new Error("deploy failed");
    }), "deploy failed");
    is(rf(w1.cache), w1.orig);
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

    const piStage = td();
    const hubPkg = j(piStage, "node_modules/@kulo/hub/package.json");
    const piDurDir = j(piStage, "node_modules/.pnpm/pi-durable/node_modules/@earendil-works/pi-durable");
    const piImgDir = j(piStage, "node_modules/.pnpm/pi-images/node_modules/@earendil-works/pi-images");
    writeTree(piStage, {
      "package.json": '{"name":"@kulo/desktop","type":"module"}',
      "node_modules/@kulo/hub/package.json": '{"name":"@kulo/hub","type":"module","main":"dist/index.js"}',
      "node_modules/@kulo/hub/dist/index.js": "export {};\n",
      "node_modules/@kulo/env/package.json": '{"name":"@kulo/env","type":"module","main":"dist/index.js"}',
      "node_modules/@kulo/env/dist/index.js": "export {};\n",
      "node_modules/@kulo/cli/package.json": '{"name":"@kulo/cli","type":"module","main":"dist/index.js"}',
      "node_modules/@kulo/cli/dist/index.js": "export {};\n",
      "node_modules/@kulo/recovery/package.json": '{"name":"@kulo/recovery","type":"module","main":"dist/index.js"}',
      "node_modules/@kulo/recovery/dist/index.js": "export const readReleaseManifest = async () => ({}); export const verifyRelease = async () => {};\n",
    });
    const realHubReq = createRequire(urlPath("../packages/hub/package.json"));
    const cipherPkg = "better-sqlite3-multiple-ciphers";
    const cipherRoot = path.dirname(realHubReq.resolve(`${cipherPkg}/package.json`));
    const cipherDest = j(piStage, "node_modules", cipherPkg);
    for (const sub of ["package.json", "lib", "prebuilds"]) {
      fs.cpSync(j(cipherRoot, sub), j(cipherDest, sub), { recursive: true });
    }
    const realPiDurRoot = path.resolve(path.dirname(realHubReq.resolve("@earendil-works/pi-durable/images/pi-images/node")), "../../..");
    const realPiImgRoot = path.dirname(createRequire(j(realPiDurRoot, "package.json")).resolve("@earendil-works/pi-images/pi-images.wasm"));
    fs.cpSync(realPiDurRoot, piDurDir, { recursive: true });
    fs.cpSync(realPiImgRoot, piImgDir, { recursive: true });
    md(j(piStage, "node_modules/@kulo/hub/node_modules/@earendil-works"));
    ln(path.relative(j(piStage, "node_modules/@kulo/hub/node_modules/@earendil-works"), piDurDir),
      j(piStage, "node_modules/@kulo/hub/node_modules/@earendil-works/pi-durable"), "dir");
    md(j(piStage, "node_modules/.pnpm/pi-durable/node_modules/@earendil-works"));
    ln(path.relative(j(piStage, "node_modules/.pnpm/pi-durable/node_modules/@earendil-works"), piImgDir),
      j(piStage, "node_modules/.pnpm/pi-durable/node_modules/@earendil-works/pi-images"), "dir");
    const piWasm = j(piImgDir, "pi-images.wasm");
    is(await assertBundledPiImagesWasm(piStage, hubPkg), fs.realpathSync(piWasm));
    const codemode = fs.realpathSync(urlPath("../packages/hub/node_modules/@earendil-works/pi-codemode"));
    const quickjs = path.dirname(createRequire(j(codemode, "package.json")).resolve("quickjs-wasi/quickjs.wasm"));
    const hubModules = j(path.dirname(hubPkg), "node_modules");
    const codeDir = j(hubModules, "@earendil-works/pi-codemode"), jsDir = j(hubModules, "quickjs-wasi");
    fs.cpSync(codemode, codeDir, { recursive: true });
    fs.cpSync(quickjs, jsDir, { recursive: true });
    const { worker, wasm } = await assertBundledQuickJS(piStage, hubPkg);
    eq([worker, wasm], [fs.realpathSync(j(codeDir, "dist/runtime/worker.js")), fs.realpathSync(j(jsDir, "quickjs.wasm"))]);
    for (const resource of [worker, wasm]) {
      const saved = fs.readFileSync(resource);
      rm(resource);
      await rej(assertBundledQuickJS(piStage, hubPkg));
      const outside = j(td(), path.basename(resource));
      fs.writeFileSync(outside, saved);
      ln(outside, resource);
      await rej(assertBundledQuickJS(piStage, hubPkg), "指向安装包外部");
      rm(resource);
      fs.writeFileSync(resource, "corrupt");
      await rej(assertBundledQuickJS(piStage, hubPkg), "QuickJS Worker 与 WASM 自检失败");
      fs.writeFileSync(resource, saved);
    }
    const smokeRt = td();
    writeTree(smokeRt, { "recovery/package.json": '{"type":"module"}', "recovery/index.js": "export {};\n" });
    is(await runPackagedSmokeTest(process.execPath, piStage, smokeRt), undefined);
    if (process.platform !== "win32") {
      const llamaBin = j(piStage, `node_modules/@kulo/hub/native/llama-${process.platform}-${process.arch}/llama-server`);
      md(path.dirname(llamaBin));
      fs.writeFileSync(llamaBin, "#!/bin/sh\necho 'version: 1.2.0-test' >&2\n", { mode: 0o755 });
      is(await runPackagedSmokeTest(process.execPath, piStage, smokeRt), undefined);
      fs.writeFileSync(llamaBin, "#!/bin/sh\necho 'broken' >&2\nexit 1\n", { mode: 0o755 });
      await rej(runPackagedSmokeTest(process.execPath, piStage, smokeRt), "内置 GPU 推理引擎自检失败");
      rm(path.dirname(llamaBin), { recursive: true });
    }
    const savedWasm = fs.readFileSync(piWasm);
    fs.writeFileSync(piWasm, "not-valid-wasm");
    await rej(runPackagedSmokeTest(process.execPath, piStage, smokeRt));
    const extWasm = j(td(), "outside.wasm");
    fs.writeFileSync(extWasm, savedWasm);
    rm(piWasm);
    ln(extWasm, piWasm);
    await rej(assertBundledPiImagesWasm(piStage, hubPkg), "指向安装包外部");
    rm(piWasm);
    md(piWasm);
    await rej(assertBundledPiImagesWasm(piStage, hubPkg), /Cannot find module|缺少运行文件/);
    rm(piWasm, { recursive: true });
    await rej(assertBundledPiImagesWasm(piStage, hubPkg));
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
    is(parseCodeSigningIdentities(ids).length, 3);
    const resId = (signIdentity: string, list?: string) =>
      resolveMacSignIdentity({ signIdentity, ...(list !== undefined ? { listIdentities: async () => list } : {}) });
    const noKulo = ids.split("\n").filter((l) => !l.includes("Kulo")).join("\n");
    const onlyDev = idLine(1, "2", apple);
    for (const [sig, list, exp] of [
      ["Custom Cert", undefined, { identity: "Custom Cert", source: "explicit", useTimestamp: false, useHardenedRuntime: false }],
      ["adhoc", undefined, { identity: "-", source: "explicit-adhoc", useHardenedRuntime: false }],
      ["", ids, { identity: "4".repeat(40), source: "auto", useTimestamp: false, useHardenedRuntime: false }],
      ["", noKulo, { identity: "3".repeat(40), source: "auto", useTimestamp: true, useHardenedRuntime: true }],
      ["", onlyDev, { identity: "2".repeat(40), source: "auto", useTimestamp: false, useHardenedRuntime: false }],
      ["", "0 valid identities found", { identity: "-", source: "fallback-adhoc", useHardenedRuntime: false }],
    ] as const) mo(await resId(sig, list), exp);
    await rej(resId("--bad"), "无效");
    const mkRun = () => {
      const log: string[][] = [];
      return { log, run: vi.fn(async (_f: string, a: string[]) => (log.push(a), { stdout: "", stderr: "" })) };
    };
    const sign = (o: Record<string, unknown>, app = `/tmp/${KDEV}.app`) => signMacAppBundle(app, o);
    const r1 = mkRun();
    await sign({ signIdentity: "", listIdentities: async () => onlyDev, run: r1.run });
    eq(r1.log[0], ["--force", "--sign", "2".repeat(40), "--preserve-metadata=entitlements", "--timestamp=none", `/tmp/${KDEV}.app`]);
    const rDev = mkRun();
    const devLine = idLine(1, "1", devId);
    await sign({ signIdentity: "", listIdentities: async () => devLine, run: rDev.run }, "/tmp/Kulo.app");
    eq(rDev.log[0], ["--force", "--sign", "1".repeat(40), "--options", "runtime", "--entitlements", MAC_APP_ENTITLEMENTS_PATH, "--timestamp", "/tmp/Kulo.app"]);
    const locked = vi.fn(async (_f: string, a: string[]) => {
      if (a[2] !== "-") throw new Error("errSecInteractionNotAllowed");
      return { stdout: "", stderr: "" };
    });
    mo(await sign({ signIdentity: "", listIdentities: async () => onlyDev, run: locked }), { identity: "-", source: "fallback-adhoc" });
    await rej(sign({ signIdentity: devId, run: locked }), "errSecInteractionNotAllowed");
    await rej(sign({ signIdentity: "", listIdentities: async () => devLine, run: locked }), "禁止静默降级");
    const r2 = mkRun();
    await sign({ signIdentity: "adhoc", appId: REL_ID, run: r2.run }, "/tmp/Kulo.app");
    eq(r2.log[0], ["--force", "--sign", "-", "--preserve-metadata=entitlements", "--identifier", REL_ID, "/tmp/Kulo.app"]);

    // Inside-out signing: embedded Mach-O (including read-only kulo-vault-keychain), framework, helper .app, outer .app
    const fakeBundle = j(td(), "Kulo.app");
    const execMachO = makeThinMachO(0x0100000c, "11".repeat(16));
    execMachO.writeUInt32LE(2, 12); // MH_EXECUTE
    const dylibMachO = makeThinMachO(0x0100000c, "22".repeat(16));
    dylibMachO.writeUInt32LE(6, 12); // MH_DYLIB
    const javaClass = Buffer.alloc(16);
    javaClass.writeUInt32BE(0xcafebabe, 0);
    javaClass.writeUInt32BE(0x0000003d, 4); // Java 17 class file (not Mach-O universal)
    const kcPath = j(fakeBundle, "Contents/Resources/app/kulo-vault-keychain");
    const libPath = j(fakeBundle, "Contents/Resources/app/libfoo.dylib");
    const clsPath = j(fakeBundle, "Contents/Resources/app/Fake.class");
    const cleanupPath = j(fakeBundle, "Contents/Resources/runtime/recovery/macos-worker-cleanup");
    const cleanupMetaPath = j(fakeBundle, "Contents/Resources/runtime/recovery/kulo-cleanup-runtime.json");
    const fwLibPath = j(fakeBundle, "Contents/Frameworks/Test.framework/Versions/A/libbar.dylib");
    const helperPath = j(fakeBundle, "Contents/Frameworks/Kulo Helper.app");
    writeFile(kcPath, execMachO);
    ch(kcPath, 0o500);
    writeFile(libPath, dylibMachO);
    writeFile(clsPath, javaClass);
    writeFile(cleanupPath, execMachO);
    ch(cleanupPath, 0o500);
    writeFile(cleanupMetaPath, JSON.stringify({ formatVersion: 1, file: "macos-worker-cleanup", sha256: "0".repeat(64) }) + "\n");
    ch(cleanupMetaPath, 0o444);
    writeFile(fwLibPath, dylibMachO);
    md(j(helperPath, "Contents/MacOS"));
    eq([await classifyMachOFile(kcPath), await classifyMachOFile(libPath), await classifyMachOFile(clsPath)], ["executable", "library", null]);
    const rInOut = mkRun();
    await signMacAppBundle(fakeBundle, { signIdentity: devId, run: rInOut.run });
    const signedTargets = rInOut.log.map((a) => a.at(-1));
    is(perm(kcPath), 0o500);
    is(perm(cleanupPath), 0o500);
    is(perm(cleanupMetaPath), 0o444);
    eq(readJson(cleanupMetaPath), { formatVersion: 1, file: "macos-worker-cleanup", sha256: sha256(execMachO) });
    eq(signedTargets, [kcPath, libPath, cleanupPath, fwLibPath, j(fakeBundle, "Contents/Frameworks/Test.framework"), helperPath, fakeBundle]);
    has(rInOut.log[0]!, "--identifier");
    has(rInOut.log[0]!, "io.kulo.connection-vault-helper");
    has(rInOut.log[0]!, MAC_RUNTIME_ENTITLEMENTS_PATH);
    expect(rInOut.log[1]).not.toContain("--entitlements");
    has(rInOut.log.at(-1)!, "--options");
    has(rInOut.log.at(-1)!, "runtime");
    expect(rInOut.log.at(-1)).not.toContain("--deep");

    // Notary auth resolution (API key + keychain profile + auto-detected kulo-notary) & hard gate
    eq(resolveAppleNotaryAuth({ env: {} }), null);
    mo(resolveAppleNotaryAuth({ env: { KULO_APPLE_API_KEY_ID: "K1", KULO_APPLE_API_ISSUER_ID: "I1", KULO_APPLE_API_KEY_P8: "P8" } }), { mode: "api-key", keyId: "K1" });
    mo(resolveAppleNotaryAuth({ env: { KULO_APPLE_NOTARY_PROFILE: "kulo-notary" } }), { mode: "keychain-profile", profile: "kulo-notary" });
    mo(await resolveEffectiveAppleNotaryAuth({ env: {}, hasKeychainProfile: async () => true }), { mode: "keychain-profile", profile: DEFAULT_APPLE_NOTARY_PROFILE, autoDetected: true });
    eq(await resolveEffectiveAppleNotaryAuth({ env: {}, hasKeychainProfile: async () => false }), null);
    await rej(notarizeMacArtifact("/tmp/Kulo.dmg", { env: {}, requireNotarize: true }), "缺少 Apple 公证凭据");
    const rNotary = mkRun();
    is(await notarizeMacArtifact("/tmp/Kulo.dmg", { env: {}, hasKeychainProfile: async () => true, run: rNotary.run }), true);
    eq(rNotary.log.map((a) => a[0]), ["notarytool", "stapler", "stapler", "-a"]);
    has(rNotary.log[0]!, "--keychain-profile");
    has(rNotary.log[0]!, DEFAULT_APPLE_NOTARY_PROFILE);

    eq([APP_NAME, APP_ID, resolveTarget({})], ["Kulo", REL_ID, { appName: "Kulo", appId: REL_ID }]);
    eq(resolveDesktopAppIdentity(), { appName: "Kulo", bundleId: REL_ID, sessionPartition: "persist:kulo" });
  });

  it("rewrites Thin/Fat32/Fat64 Mach-O UUIDs and audits scripts/NSIS/release.yml", async () => {
    const [ARM, X64, U_HEX] = [0x0100000c, 0x01000007, "4c4c448455553144a1042ea30dd34d47"];
    const [arm64, x64] = [makeThinMachO(ARM, U_HEX), makeThinMachO(X64, U_HEX)];
    const patchU = (b: Buffer, appId: string, role = "main") => patchMachOUuidBuffer(b, { appId, role });
    const [devA, devB, rel, helper] = [patchU(arm64, DEV_ID), patchU(arm64, DEV_ID), patchU(arm64, REL_ID), patchU(arm64, DEV_ID, "helper")];
    const devUuid = devA.slices[0]!.patchedUuid;
    eq([devA.buffer.equals(devB.buffer), devUuid !== "4C4C4484-5555-3144-A104-2EA30DD34D47", readMachOUuidsFromBuffer(devA.buffer)],
      [true, true, [{ cpuType: ARM, uuid: devUuid }]]);
    expect([rel.slices[0]!.patchedUuid, helper.slices[0]!.patchedUuid]).not.toContain(devUuid);
    for (const [is64, appId] of [[false, DEV_ID], [true, REL_ID]] as const) {
      const p = patchU(makeFatMachO(is64, [[ARM, arm64], [X64, x64]]), appId);
      eq([p.slices.length, p.slices[0]!.patchedUuid !== p.slices[1]!.patchedUuid, readMachOUuidsFromBuffer(p.buffer).map((s) => s.uuid)],
        [2, true, p.slices.map((s) => s.patchedUuid)]);
    }
    const bundle = j(td(), `${KDEV}.app`);
    const launchers = [`Contents/MacOS/${KDEV}`, ...["", " (GPU)", " (Plugin)", " (Renderer)"].map((s) => `Contents/Frameworks/${KDEV} Helper${s}.app/Contents/MacOS/${KDEV} Helper${s}`)];
    for (const p of launchers) writeFile(j(bundle, p), arm64);
    const [fw, nodeBin] = [j(bundle, "Contents/Frameworks/Electron Framework.framework/Electron Framework"), j(bundle, "Contents/Resources/runtime/node")];
    writeFile(fw, arm64);
    writeFile(nodeBin, arm64);
    const patched = await patchMacAppBundleUuids(bundle, { appId: DEV_ID, appName: KDEV });
    eq([new Set(patched.map((p) => p.slices[0]!.patchedUuid)).size, fs.readFileSync(fw).equals(arm64), fs.readFileSync(nodeBin).equals(arm64)], [5, true, true]);
    const scriptsDir = path.resolve("packages/desktop/scripts");
    for (const entry of fs.readdirSync(scriptsDir).filter((f) => f.endsWith(".mjs"))) {
      for (const m of rf(j(scriptsDir, entry)).matchAll(/\bimport\(\s*([^)]+)\)/g)) {
        const arg = m[1]!.trim();
        if (!/^['"`]/.test(arg)) expect(arg, `${entry}: ${arg}`).toMatch(/^pathToFileURL\(/);
      }
    }
    const nsi = rf(urlPath("../packages/desktop/scripts/nsis/installer.nsi"));
    for (const s of ['!include "LogicLib.nsh"', "ManifestLongPathAware true", "ReserveFile /plugin nsExec.dll"]) has(nsi, s);
    const execCount = (nsi.match(/nsExec::ExecToLog/g) ?? []).length;
    const wfYml = rf(urlPath("../.github/workflows/release.yml"));
    eq([
      /\b(IfFileExists\b[^\n]*\s|Goto\s+)[+-]\d+/.test(nsi),
      execCount >= 2, (nsi.match(/\bPop \$0\b/g) ?? []).length >= execCount,
      nsi.indexOf('SetOutPath "$INSTDIR"') < nsi.indexOf('File /r "${SOURCE_DIR}\\*.*"'),
    ], [false, true, true, true]);
    for (const s of [
      "platform: win32", 'extra_flags: "--require-installer"', "pnpm test tests/kulo-windows-keystore.test.ts",
      "Smoke-test NSIS silent install and uninstall", "verifyRelease failed on installed Windows payload",
      'Copy-Item -LiteralPath $setup.FullName, "$($setup.FullName).sha256" -Destination dist/release-upload',
    ]) has(wfYml, s);
  });

  nativeIt("produces a codesign-verifiable macOS binary after LC_UUID rewrite", async () => {
    const copy = j(td(), "launcher");
    await fsp.copyFile("/bin/echo", copy);
    await fsp.chmod(copy, 0o755);
    const patched = await patchMachOUuidFile(copy, { appId: DEV_ID, role: "main" });
    await execFileAsync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", `${DEV_ID}.test`, copy]);
    await execFileAsync("/usr/bin/codesign", ["--verify", "--strict", copy]);
    const { stdout: dump } = await execFileAsync("/usr/bin/dwarfdump", ["--uuid", copy]);
    for (const s of patched.slices) eq([dump.includes(s.patchedUuid), dump.includes(s.originalUuid)], [true, false]);
    is((await execFileAsync(copy, ["kulo-uuid-ok"])).stdout.trim(), "kulo-uuid-ok");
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
      eq([k.length, ks.readPinnedBackendForDiagnostics(), (await ks.getOrCreateKey(ns, false)).equals(k)], [32, backend, true]);
      return k;
    };
    const secrets = new Map<string, string>();
    const s1 = mkKs(td(), {
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      secretToolPaths: [makeExecutable(td(), "secret-tool")],
      runProcess: async (_c, args, input) => {
        const key = args.at(-1)!;
        if (args[0] === "lookup") return secrets.has(key) ? { status: 0, output: Buffer.from(secrets.get(key)!) } : fail;
        if (args[0] === "store") return (secrets.set(key, String(input ?? "")), ok);
        if (args[0] === "clear") return (secrets.delete(key), ok);
        return fail;
      },
    });
    is(await s1.checkAvailability(), undefined);
    await verifyTier(s1, "secret-service");
    const callsLog: string[][] = [];
    const s2 = mkKs(td(), {
      systemdCredsPaths: [makeExecutable(td(), "systemd-creds")],
      runProcess: async (_c, args, input) => {
        callsLog.push(args);
        const raw = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ""), "utf8");
        if (args[0] === "encrypt") return { status: 0, output: Buffer.from(`SEALED:${raw.toString("base64")}`) };
        if (args[0] === "decrypt" && raw.toString().startsWith("SEALED:")) {
          return { status: 0, output: Buffer.from(raw.toString().slice(7), "base64") };
        }
        return fail;
      },
    });
    await verifyTier(s2, "systemd-creds-user");
    is(callsLog.some((c) => c[0] === "encrypt" && c.includes("--user") && c.includes("--with-key=host")), true);
    const [idDir, st3] = [td(), td()];
    const machineIdPaths = { etc: j(idDir, "etc-id"), dbus: j(idDir, "dbus-id") };
    const k3 = await verifyTier(mkKs(st3, { machineIdPaths }), "sealed-file");
    writeFile(machineIdPaths.etc, `${"a".repeat(32)}\n`);
    is((await mkKs(st3, { machineIdPaths }).getOrCreateKey(ns, false)).equals(k3), true);
    const legDir = td();
    writeJson(j(legDir, "connection-vault.json"), { formatVersion: 1, entries: { a: {} } });
    const sLeg = mkKs(legDir);
    await rejO(sLeg.checkAvailability(), { code: "connection_vault_locked" });
    await rejO(sLeg.getOrCreateKey(ns, false), { code: "connection_vault_locked" });
    const lockStore = mkKs(td());
    is(await lockStore.runExclusive(() =>
      lockStore.runExclusive(async () => (await lockStore.getOrCreateKey("b".repeat(64), true)).length),
    ), 32);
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
    eq([env, env.SECRET_TOKEN], [oc({ SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" }), undefined]);
    const shim = td();
    writeTree(shim, {
      "node_modules/pnpm/bin/pnpm.mjs": "console.log('ok');\n",
      "pnpm.cmd": '@ECHO off\r\n"%dp0%\\node_modules\\pnpm\\bin\\pnpm.mjs" %*\r\n',
      "recovery/bin.js": "console.log('dp0');\n",
      "kulo-tool.cmd": '@ECHO off\r\n"%~dp0recovery\\bin.js" %*\r\n',
      "plain.bat": "@ECHO off\r\necho hi\r\n",
    });
    const node = "/fake/node.exe";
    mo(sp(j(shim, "pnpm.cmd"), ["--version"], { platform: "win32", execPath: node }), {
      command: node, args: [j(shim, "node_modules/pnpm/bin/pnpm.mjs"), "--version"],
    });
    mo(sp("kulo-tool.cmd", ["check"], { platform: "win32", execPath: node, env: { PATH: `/none;${shim}` } }), {
      command: node, args: [j(shim, "recovery/bin.js"), "check"],
    });
    const bat = sp(j(shim, "plain.bat"), ["C:\\My Dir\\", "hello!world"], { platform: "win32" });
    eq([bat.args.slice(0, 4), bat.windowsVerbatimArguments, quoteWindowsCmdArg("C:\\My Dir\\"), quoteWindowsCmdArg("a!b")],
      [["/d", "/s", "/v:off", "/c"], true, '"C:\\My Dir\\\\"', '"a!b"']);
    for (const [arg, pat] of [["bad\narg", /newline/i], ["%PATH%", /variable expansion/i], ["%~dp0", /variable expansion/i]] as const) {
      thr(() => quoteWindowsCmdArg(arg), pat);
    }
    const sup = supervisedCommand([bat.command, ...bat.args], shim, undefined, { windowsVerbatimArguments: true });
    eq([
      JSON.parse(sup[5]!), renderPeerInstaller("posix").includes("KULO_PEER_HUB_URL=${KULO_PEER_HUB_URL%/}"),
      resolveSystemTarExecutable("win32", { SystemRoot: "C:\\NoWin" }), resolveSystemTarExecutable("linux", {}),
    ], [{ command: [bat.command, ...bat.args], windowsVerbatimArguments: true }, true, "tar.exe", "tar"]);
    for (const [inp, exp] of [
      [{ platform: "darwin", homeDir: "/Users/alice" }, "/Users/alice/Library/Application Support/Kulo"],
      [{ platform: "win32", homeDir: "C:\\Users\\alice", env: { APPDATA: "C:\\AppData" } }, path.win32.join("C:\\AppData", "Kulo")],
      [{ platform: "linux", homeDir: "/home/alice", env: { XDG_CONFIG_HOME: "/srv/xdg" } }, "/srv/xdg/Kulo"],
      [{ platform: "linux", homeDir: "/home/alice", env: {} }, "/home/alice/.config/Kulo"],
    ] as Array<[Parameters<typeof resolveDefaultHostDataDir>[0], string]>) is(resolveDefaultHostDataDir(inp), exp);
    const layout = resolveKuloHostLayout(td());
    is(readExistingHostRuntimeToken(layout.tokenPath), undefined);
    const tok = ensureHostRuntimeToken(layout);
    eq([/^[a-f0-9]{64}$/.test(tok), readExistingHostRuntimeToken(layout.tokenPath), readHostRuntimePort(layout)], [true, tok, 0]);
    saveHostRuntimePort(layout, 18442);
    saveHostRuntimePort(layout, 18442);
    is(readHostRuntimePort(layout), 18442);
    thr(() => saveHostRuntimePort(layout, 18443), "不一致");
    eq(KULO_RUNTIME_INSTANCE_FILES, expect.arrayContaining(["kulo-runtime-owner.sqlite", "kulo-runtime-owner.sqlite-wal", "kulo-runtime-endpoint.json"]));
    has(HUB_STATE_LOCK_FILES as unknown as string, "hub-owner.sqlite");
    const ro = td(false);
    writeFile(j(ro, "sub/locked.txt"), "ro", 0o444);
    ch(j(ro, "sub"), 0o555);
    removeReadonlyTreeSync(ro);
    is(ex(ro), false);
    const winBase = { workspaceDir: "C:\\p", temporaryDir: "C:\\t", executable: "C:\\node.exe", protectedPaths: ["C:\\.ssh"], port: 3000 };
    mo(pol({ ...winBase, networkBackend: "basic" }).network, { backend: "basic", localConnectPorts: [], localListenPorts: [] });
    for (const network of [{ offline: true }, { localConnectPorts: [5432] }]) {
      thr(() => pol({ ...winBase, networkBackend: "basic", network }), /WFP/i);
    }
    mo(pol({ ...winBase, networkBackend: "wfp", network: { offline: true, localConnectPorts: [5432] } }).network,
      { backend: "wfp", offline: true, localConnectPorts: [5432] });
    const [basic, full, broken] = [
      ["fs", "bash", "worker-isolation-basic", "worker-wfp-setup-required"],
      ["fs", "bash", "worker-isolation", "worker-wfp-network"],
      ["fs", "bash", "worker-isolation-unavailable"],
    ];
    eq([
      iso(basic), strictIso(basic), iso(full), strictIso(full), iso(broken),
      hasWorkerIsolation(makeEnvDescriptor({ id: "w1", platform: "win32", capabilities: basic })),
      hasWorkerIsolation(makeEnvDescriptor({ id: "w2", platform: "win32", capabilities: broken })),
    ], [true, false, true, true, false, true, false]);
    const [pNode, pRes, wIcon] = [resolvePackagedNodePath, resolvePackagedRescuePath, resolveWindowIconPath];
    eq([
      pNode("/res", "win32"), pNode("/res", "linux"), pRes("/res", "win32"), pRes("/res", "darwin"),
      wIcon(assetsDir, "darwin"), wIcon(assetsDir, "win32"), wIcon(assetsDir, "linux"),
    ], [
      j("/res/runtime/node.exe"), j("/res/runtime/node"), j("/res/runtime/kulo-rescue.cmd"), j("/res/runtime/kulo-rescue"),
      undefined, j(assetsDir, "kulo.ico"), j(assetsDir, "kulo-icon.png"),
    ]);
    for (const [plat, dark, f, template] of [
      ["darwin", true, "kulo-trayTemplate.png", true], ["win32", true, "kulo-tray-dark.png", false], ["linux", false, "kulo-tray-light.png", false],
    ] as const) eq(resolveDesktopTrayIconChoice(assetsDir, plat, false, dark), { iconPath: j(assetsDir, f), template });
    const [attDir, att] = [td(), tryAttachExternalHostRuntime];
    eq([
      await att(attDir, { readToken: () => "a".repeat(64), discover: async () => ({ url: new URL("http://127.0.0.1:7799/") }) }),
      await att(attDir, { readToken: () => undefined, discover: vi.fn() }),
    ], [{ url: "http://127.0.0.1:7799", token: "a".repeat(64) }, undefined]);
    const cliWrap = renderLinuxCliWrapper("/opt/Kulo", "Kulo");
    for (const s of ["host|hub|dev|open|join|env|chat", 'exec "$KULO_NODE" "$KULO_CLI" "$@"', 'exec "$KULO_INSTALL_DIR/Kulo" "$@"']) has(cliWrap, s);
    has(renderLinuxRuntimeHostWrapper(), "headless-host.js");
  });
});

describe("desktop window geometry and state persistence", () => {
  it("resolves defaults, multi-monitor coordinates, disconnected relocations, and clamping", () => {
    const [small, right, left, above] = [
      disp(0, 25, 1280, 775), disp(1512, 25, 2560, 1415), disp(-1920, 0, 1920, 1080), disp(0, -1080, 1920, 1080),
    ];
    for (const [saved, displays, expected] of [
      [undefined, [macbook], { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT, ...minDims, isMaximized: false, isFullScreen: false }],
      [undefined, [small], { width: 1280, height: 775, ...minDims, isMaximized: false, isFullScreen: false }],
      [rect(-1800, 90, 1440, 900), [left, macbook], { ...rect(-1800, 90, 1440, 900), ...minDims }],
      [rect(1800, 120, 1800, 1100, true), [macbook], { ...rect(0, 25, 1512, 957, true), ...minDims }],
      [rect(2000, 100, 1000, 700, false, true), [macbook], { ...rect(256, 154, 1000, 700, false, true), ...minDims }],
      [rect(300, 100, 1800, 1100), [macbook], { ...rect(0, 25, 1512, 957), ...minDims }],
      [rect(100, -30, 1000, 700), [macbook], box(100, 25, 1000, 700)],
      [rect(100, -200, 1000, 700), [above, macbook], box(100, -200, 1000, 700)],
      [rect(1600, 80, 1600, 1000), [macbook, right], box(1600, 80, 1600, 1000)],
    ] as Array<[Parameters<typeof resolveWindowLaunchOptions>[0], DisplayWorkAreaLike[], Record<string, unknown>]>) {
      mo(resolveWindowLaunchOptions(saved, displays, displays.includes(small) ? small : macbook), expected);
    }
  });

  it("persists maximize, async fullscreen, debounced resizes, hidden/minimized states, and file guards", () => {
    vi.useFakeTimers();
    const dir = td();
    const m1 = mountWin(dir, box(66, 40, 1380, 920), { echoNormal: true });
    eq([m1.launch.isMaximized, calls(m1.win.maximize)], [false, 0]);
    m1.act({ maximized: true }, macbook.workArea, "maximize", { flush: true, detach: true });
    eq([perm(m1.file), m1.read()], [0o600, rect(66, 40, 1380, 920, true)]);
    const m2 = mountWin(dir, undefined, { echoNormal: true });
    eq([m2.launch, calls(m2.win.maximize)], [{ ...rect(66, 40, 1380, 920, true), ...minDims }, 1]);
    m2.act({ maximized: false }, box(120, 80, 1100, 760), "unmaximize");
    m2.store.reveal(m2.win);
    eq([calls(m2.win.maximize), calls(m2.win.show), m2.read()], [1, 2, rect(120, 80, 1100, 760)]);
    m2.store.detach();

    const [fsDir, fsNorm, fsFull] = [td(), box(100, 60, 1200, 820), box(0, 0, 1512, 982)];
    mountWin(fsDir, fsNorm).act({ fullScreen: true }, fsFull, "enter-full-screen", { n: fsNorm, flush: true, detach: true });
    const mf2 = mountWin(fsDir);
    expect(mf2.win.setFullScreen).toHaveBeenCalledWith(true);
    mf2.act(undefined, fsFull, ["resize", "move", "unmaximize"]);
    adv(400);
    mf2.store.flush();
    eq(mf2.read(), rect(100, 60, 1200, 820, false, true));
    mf2.act({ fullScreen: true }, undefined, "enter-full-screen");
    mf2.act({ fullScreen: false }, fsNorm, "leave-full-screen", { detach: true });
    eq(mf2.read(), rect(100, 60, 1200, 820));

    const db = mountWin(td(), box(66, 40, 1380, 920), { debounceMs: 250 });
    db.act(undefined, box(20, 25, 1400, 900), "resize");
    adv(100);
    is(ex(db.file), false);
    db.act(undefined, macbook.workArea, ["move", "resize"]);
    adv(250);
    eq(db.read(), rect(0, 25, 1512, 957));
    db.act(undefined, box(200, 120, 980, 700), "resize", { flush: true, detach: true });
    eq(db.read(), rect(200, 120, 980, 700));

    const [hDir, hNorm] = [td(), box(80, 50, 1300, 860)];
    const mh = mountWin(hDir, hNorm);
    mh.act({ maximized: true }, macbook.workArea, ["maximize", "close"], { n: hNorm });
    mh.act({ visible: false, maximized: false }, box(0, 0, 400, 560), [], { flush: true });
    eq(mh.read(), rect(80, 50, 1300, 860, true));
    mh.act({ visible: true, minimized: true }, box(-32000, -32000, 160, 28), [], { flush: true, detach: true });
    eq(mh.read(), rect(80, 50, 1300, 860, true));
    const ab = mountWin(hDir, hNorm, { reveal: false });
    ab.act(undefined, undefined, "resize", { flush: true, detach: true });
    eq([ab.read(), ab.win.listenerCount("resize"), ab.win.listenerCount("close")], [rect(80, 50, 1300, 860, true), 0, 0]);

    const cFile = j(td(), DESKTOP_WINDOW_STATE_FILENAME);
    const bs = { formatVersion: 1, width: 1200, height: 800, isMaximized: false, isFullScreen: false };
    for (const bad of [
      "{broken", "[]",
      ...[{ ...bs, formatVersion: 2 }, { ...bs, x: 100 }, { ...bs, width: 0 }, { ...bs, isMaximized: "yes" }, { ...bs, extra: 1 }].map((v) => JSON.stringify(v)),
    ]) {
      writeFile(cFile, bad, 0o600);
      thr(() => readDesktopWindowStateFile(cFile));
    }
    const logs: string[] = [];
    eq([createDesktopWindowStateStore({ dataDir: path.dirname(cFile), onLog: (m) => logs.push(m) }).get(), logs.length], [undefined, 1]);
    const valid = { formatVersion: 1, ...rect(50, 50, 1000, 700) };
    const sym = mkSymJson(DESKTOP_WINDOW_STATE_FILENAME, valid);
    thr(() => readDesktopWindowStateFile(sym.link));
    thr(() => writeDesktopWindowStateFile(sym.link, rect(100, 100, 1200, 800, true)), "不可用");
    eq(readJson(sym.out), valid);
    withRoDir((roDir) => {
      const wLogs: string[] = [];
      const ro = mountWin(roDir, box(100, 60, 1200, 800), { onLog: (m) => wLogs.push(m) });
      expect(() => ro.store.flush()).not.toThrow();
      is(wLogs.some((l) => l.includes("保存窗口状态失败")), true);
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
    const pref = (b: boolean, enabled: boolean, sound: boolean, badge: boolean, autoUpdate = true) =>
      ({ backgroundRunning: b, autoUpdate, notifications: { enabled, sound, badge } });
    const [dir, onChange] = [td(), vi.fn()];
    const store = mkP(dir, { onChange });
    eq([store.get(), store.update(bg(false))], [DP, pref(false, true, false, true)]);
    expect(onChange).toHaveBeenCalledWith(pref(false, true, false, true));
    eq(store.update({ notifications: { sound: true, badge: false } }), pref(false, true, true, false));
    const file = j(dir, PF);
    const p3 = pref(true, false, true, false);
    eq([perm(file), mkP(dir).update(bg(true, { enabled: false })), readDesktopPreferencesFile(file)], [0o600, p3, p3]);
    const leg = j(td(), PF);
    writeJson(leg, { formatVersion: 1, ...bg(false) }, 0o600);
    eq(readDesktopPreferencesFile(leg), { autoUpdate: true, ...bg(false, { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES }) });

    const [badDir, badChange] = [td(), vi.fn()];
    const badStore = mkP(badDir, { onChange: badChange });
    for (const v of [
      null, undefined, [], {}, { backgroundRunning: "true" }, { backgroundRunning: 1 }, { unknown: true },
      { ...bg(false), extra: 1 }, { notifications: null }, { notifications: {} },
      { notifications: { enabled: "yes" } }, { notifications: { sound: 1 } }, { notifications: { badge: true, extra: false } },
    ]) thr(() => badStore.update(v));
    eq([calls(badChange), ex(j(badDir, PF))], [0, false]);
    writeFile(j(badDir, PF), "{broken", 0o600);
    const logs: string[] = [];
    eq([mkP(badDir, { onLog: (m: string) => logs.push(m) }).get(), logs.length], [DP, 1]);
    const sym = mkSymJson(PF, { formatVersion: 1, ...bg(false) });
    thr(() => readDesktopPreferencesFile(sym.link));
    thr(() => writeDesktopPreferencesFile(sym.link, DP), "不可用");
    is(readJson<{ backgroundRunning: boolean }>(sym.out).backgroundRunning, false);
    withRoDir((roDir) => {
      const ro = mkP(roDir);
      thr(() => ro.update(bg(false)), "无法保存桌面偏好设置");
      is(ro.get().backgroundRunning, true);
    });

    const origin = "http://127.0.0.1:7799";
    const ipc = mkIpc(origin);
    let [curOwner, curOrigin]: [typeof ipc.owner | undefined, string | undefined] = [ipc.owner, origin];
    configureDesktopPreferenceHandlers({ ipc: ipc.ipc, preferences: mkP(td()), owner: () => curOwner, rendererOrigin: () => curOrigin });
    const { get, set } = DESKTOP_PREFERENCES_CHANNELS;
    eq([await ipc.inv(get), await ipc.inv(set, ipc.ev, bg(false, { sound: true }))], [DP, pref(false, true, true, true)]);
    for (const [ch, args] of [[get, ["extra"]], [set, []], [set, [bg(true), "extra"]]] as const) {
      await rej(ipc.inv(ch, ipc.ev, ...args), "参数无效");
    }
    for (const bad of [{ sender: {}, senderFrame: ipc.mf }, { sender: ipc.wc, senderFrame: { origin } }, { sender: ipc.wc, senderFrame: null }]) {
      await rej(ipc.inv(get, bad as unknown as IpcMainInvokeEvent), "无法从此页面");
      await rej(ipc.inv(set, bad as unknown as IpcMainInvokeEvent, bg(true)), "无法从此页面");
    }
    curOrigin = undefined;
    await rej(ipc.inv(get), "无法从此页面");
    curOrigin = origin;
    curOwner = undefined;
    await rej(ipc.inv(set, ipc.ev, bg(true)), "无法从此页面");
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
    for (const item of devMenu) clickMenu(item);
    eq([
      devMenu.map((i) => i.label ?? i.type),
      [cbs.onFocusWindow, cbs.onNewTopic, cbs.onOpenSettings, cbs.onQuit].map(calls),
      createDesktopTrayMenuTemplate({ appName: "Kulo", ...cbs }).map((i) => i.label ?? i.type),
    ], [
      [`显示 ${KDEV}`, "新建话题", "设置…", "separator", `退出 ${KDEV}`],
      [1, 1, 1, 1],
      ["显示 Kulo", "新建话题", "设置…", "separator", "退出 Kulo"],
    ]);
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
    eq([ctrl.isActive(), calls(t0.on), ...traySt()], [true, 0, "template", KDEV]);
    ctrl.setBadge(3);
    eq(traySt(), ["badge-light", `${KDEV} · 3 条未读`]);
    dark = true;
    ctrl.refreshTheme();
    is(lastArg(t0.setImage), "badge-dark");
    ctrl.setBadge(120);
    is(lastArg(t0.setToolTip), `${KDEV} · 99+ 条未读`);
    ctrl.setBadge(0);
    is(lastArg(t0.setImage), "template");
    for (const active of [true, false, true]) ctrl.sync(active);
    ctrl.dispose();
    ctrl.sync(true);
    eq([calls(t0.setContextMenu), calls(t0.destroy), trays.length, ctrl.isActive()], [2, 1, 2, false]);

    let wDark = false;
    const [wTray, wFocus] = [mkTray(), vi.fn()];
    const wCtrl = createDesktopTrayController({
      appName: "Kulo", platform: "win32", createTray: () => wTray,
      resolveIcon: (b) => `${b ? "badge" : "plain"}-${wDark ? "dark" : "light"}`,
      buildMenu: (t) => t, onFocusWindow: wFocus, onNewTopic: vi.fn(), onOpenSettings: vi.fn(), onQuit: vi.fn(),
    });
    wCtrl.sync(true);
    is(lastArg(wTray.setImage), "plain-light");
    wDark = true;
    wCtrl.refreshTheme();
    is(lastArg(wTray.setImage), "plain-dark");
    wTray.emitClick();
    is(calls(wFocus), 1);
    wCtrl.dispose();

    for (const [plat, opts, expected] of [
      ["darwin", undefined, [[true]]], ["darwin", { template: false }, [[false]]], ["win32", undefined, []],
    ] as const) {
      const img = { isEmpty: () => false, setTemplateImage: vi.fn() };
      eq([loadDesktopTrayIcon("/t.png", () => img, plat, opts), img.setTemplateImage.mock.calls], [img, expected]);
    }
    thr(() => loadDesktopTrayIcon("/x.png", () => ({ isEmpty: () => true, setTemplateImage: vi.fn() }), "darwin"), "无法加载任务栏常驻图标");
    const ico = fs.readFileSync(j(assetsDir, "kulo.ico"));
    eq([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)], [0, 1, 7]);
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const base of ["kulo-trayTemplate", "kulo-tray-badge-light", "kulo-tray-badge-dark", "kulo-tray-light", "kulo-tray-dark"]) {
      for (const [suf, sz] of [["", 22], ["@2x", 44]] as const) {
        const b = fs.readFileSync(j(assetsDir, `${base}${suf}.png`));
        eq([b.subarray(0, 8).equals(sig), b.readUInt32BE(16), b.readUInt32BE(20)], [true, sz, sz]);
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
    const relItems = menuOf("Kulo");
    eq([
      items.some((i) => i.label === `显示 ${KDEV}`), items.some((i) => i.label === "显示 Kulo"),
      items.some((i) => i.role === "zoomIn" && i.accelerator === "CmdOrCtrl+="),
      relItems.some((i) => i.label === "显示 Kulo") && relItems.some((i) => i.role === "quit" && i.label === "退出 Kulo"),
    ], [true, false, true, true]);
    for (const [role, label] of [
      ["about", `关于 ${KDEV}`], ["hide", `隐藏 ${KDEV}`], ["quit", `退出 ${KDEV}`],
      ["close", "关闭窗口"], ["pasteAndMatchStyle", "粘贴并匹配样式"], ["minimize", "最小化"],
    ] as const) is(items.some((i) => i.role === role && i.label === label), true);
    const byAcc = new Map(items.filter((i) => i.accelerator).map((i) => [i.accelerator!, i]));
    for (const [acc, expected] of [
      ["CmdOrCtrl+,", "open-settings"], ["CmdOrCtrl+N", "new-topic"], ["CmdOrCtrl+S", "save-active"],
      ["CmdOrCtrl+F", "find-in-conversation"], ["CmdOrCtrl+K", "search-conversations"],
      ["CmdOrCtrl+\\", "toggle-left-panel"], ["CmdOrCtrl+Shift+\\", "toggle-right-panel"],
      ["CmdOrCtrl+1", "open-main-chat"], ["CmdOrCtrl+.", "stop-generation"], ["CmdOrCtrl+Shift+C", "copy-last-reply"],
    ] as const) {
      clickMenu(byAcc.get(acc));
      is(cmds.at(-1), expected);
    }
    byAcc.get("CmdOrCtrl+R")!.click?.({} as never, { webContents: { reload: vi.fn() } } as never, {} as never);
    is(calls(reload), 1);
    const [isCmd, rev] = [isDesktopAppCommand, shouldRevealWindowForCommand];
    for (const c of DESKTOP_APP_COMMANDS) is(isCmd(c), true);
    eq([isCmd("arbitrary-ipc"), isCmd("focus-composer"), rev("new-topic"), rev("open-settings"), rev("save-active")],
      [false, false, true, true, false]);

    const { handleClose: hClose, handleLeaveFullScreen: hLeave, handleWillPreventUnload: hUnload, handleFocusOrActivate: hFocus, requestReload: reqRel } = createMainWindowCloseController();
    let fullScreen = false;
    const win = {
      isDestroyed: () => false, isFullScreen: () => fullScreen,
      setFullScreen: vi.fn((f: boolean) => (fullScreen = f)), hide: vi.fn(), webContents: { reload: vi.fn() },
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
    eq([...evs.map((e) => calls(e.preventDefault)), win.setFullScreen.mock.calls[0]?.[0], calls(win.hide), calls(cRel), calls(cCloseNo)],
      [1, 0, 1, 0, 1, 0, 0, 1, false, 2, 0, 1]);

    const ctx = createDesktopContextMenuTemplate;
    const [onPaste, onSpell, onLink] = [vi.fn(), vi.fn(), vi.fn()];
    const ed = ctx({
      isEditable: true, selectionText: "helo", misspelledWord: "helo", dictionarySuggestions: ["hello", "help"],
      editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: false, canDelete: true, canSelectAll: true, canEditRichly: true },
    }, { hasClipboardContent: true, onPaste, onReplaceMisspelling: onSpell });
    eq(ed.map((i) => i.label).filter(Boolean), ["hello", "help", "撤销", "重做", "剪切", "复制", "粘贴", "粘贴并匹配样式", "删除", "全选"]);
    clickMenu(ed.find((i) => i.label === "hello"));
    clickMenu(ed.find((i) => i.label === "粘贴"));
    eq([onSpell.mock.calls, calls(onPaste)], [[["hello"]], 1]);
    mo(ctx({ isEditable: true, selectionText: "", editFlags: { canPaste: false, canSelectAll: false } }).find((i) => i.label === "粘贴")!,
      { role: "paste", label: "粘贴", enabled: false });
    const sel = ctx({ isEditable: false, selectionText: "选中文字", editFlags: { canCopy: true } }, { copyLinkUrl: "https://example.com/docs", onCopyLink: onLink });
    eq(sel.map((i) => i.label), ["复制", "复制链接"]);
    clickMenu(sel[1]);
    eq([onLink.mock.calls, ctx({ isEditable: false, selectionText: "   " })], [[["https://example.com/docs"]], []]);
    const shellSrc = rf(urlPath("../packages/desktop/src/shell.ts"));
    has(shellSrc, "backgroundColor: resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors)");
    // Only the renderer knows which conversation was actually visible.
    expect(shellSrc).not.toMatch(/notifications\.badge\s*&&\s*!isFocused\(|(?:w\.on\("focus"|app\.focus\()[^\n]*applyBadge\(0\)/);
    expect(shellSrc).toMatch(/nativeTheme\.on\("updated",\s*\(\)\s*=>\s*\{[\s\S]*?trayController\.refreshTheme\(\)[\s\S]*?window\.setBackgroundColor\(resolveWindowBackgroundColor\(nativeTheme\.shouldUseDarkColors\)\)[\s\S]*?\}\)/);
    expect((shellSrc.match(/flushPendingBootIntent\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    eq([shellSrc.includes("bootIntentQueue.clear()"), shellSrc.includes("focus-composer")], [true, false]);
  });

  it("rechecks quiet hours after coalescing, rejects force and invalidates stale or read notifications", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T22:59:59Z"));
    const policy = { enabled: true, mode: "strict", start: "23:00", end: "08:00", timezone: "UTC", revision: 2 };
    const fetchPolicy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(policy));
    const hub = { url: "http://localhost", token: "fixture" };
    const permission = createDesktopNotificationPermission(() => hub);
    const showNotification = vi.fn();
    const mgr = createDesktopNotifications({
      authorize: permission.authorize, isSupported: () => true, isWindowFocused: () => false, coalesceMs: 1000,
      showNotification, onFocusWindow: vi.fn(),
    });
    const reply = { title: "回复", dedupeKey: "root" };
    expect(mgr.notify(reply)).toBe(true);
    expect(fetchPolicy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchPolicy).toHaveBeenCalledOnce();
    expect(await mgr.notify({ ...reply, force: true, soundOverride: true })).toBe(false);
    policy.mode = "smart";
    expect(await mgr.notify({ ...reply, force: true })).toBe(false);
    vi.setSystemTime(new Date("2026-08-02T08:00:00Z"));
    mgr.notify({ ...reply, eventId: "read" });
    mgr.cancel("read");
    await vi.advanceTimersByTimeAsync(1000);
    const inFlight = mgr.notify({ ...reply, force: true });
    permission.invalidate(3);
    expect(await inFlight).toBe(false);
    expect(await mgr.notify({ ...reply, force: true })).toBe(false);
    fetchPolicy.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({ enabled: false }));
    expect(await mgr.notify({ ...reply, force: true })).toBe(false);
    expect(await mgr.notify({ ...reply, force: true })).toBe(false);
    expect(showNotification).not.toHaveBeenCalled();
    policy.revision = 3;
    expect(await mgr.notify({ ...reply, force: true })).toBe(true);
    expect(showNotification).toHaveBeenCalledOnce();
    mgr.dispose();
  });

  it("claims only eligible smart emergency events in the native process and never falls back to normal delivery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T07:59:00Z"));
    const policy = { enabled: true, mode: "smart", start: "23:00", end: "08:00", timezone: "UTC", revision: 2 };
    const hub = { url: "http://localhost", token: "fixture" };
    const permit = createDesktopNotificationPermission(() => hub);
    const showNotification = vi.fn(), claims: unknown[] = [];
    const good = { allowed: true, revision: 2, expiresAt: Date.now() + 3000 };
    let focused = false, enabled = true, supported = true;
    const respond = vi.fn().mockResolvedValueOnce(good).mockResolvedValueOnce({ ...good, expiresAt: Date.now() })
      .mockResolvedValueOnce({ ...good, revision: 1 }).mockResolvedValueOnce({ ...good, allowed: false })
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ allowed: true })
      .mockImplementationOnce(async () => { focused = true; return good; });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      if (options?.method !== "POST") return Response.json(policy);
      if (String(url) === "http://localhost/api/quiet-hours/claim" && options.redirect === "error") {
        claims.push(JSON.parse(String(options.body)));
      }
      return Response.json(await respond());
    });
    const mgr = createDesktopNotifications({
      authorize: permit.authorize, isSupported: () => supported, isWindowFocused: () => focused,
      getPreferences: () => ({ enabled, sound: false }), showNotification, onFocusWindow: vi.fn(),
    });
    const id = (i: number) => "quiet-urgent:" + String(i).padStart(64, "0");
    const send = (i: number) => mgr.notify({ title: "Kulo", eventId: id(i), topicId: "root", force: true, soundOverride: true, dedupeKey: "topic:root" });
    expect(await send(1)).toBe(true);
    expect(await send(1)).toBe(false);
    for (let i = 2; i <= 7; i++) expect(await send(i)).toBe(false);
    expect(await send(8)).toBe(false);
    focused = false; enabled = false;
    expect(await send(9)).toBe(false);
    enabled = true; supported = false;
    expect(await send(10)).toBe(false);
    supported = true; policy.mode = "strict"; policy.revision++;
    expect(await send(11)).toBe(false);
    policy.enabled = false; policy.revision++;
    expect(await send(12)).toBe(false);
    expect(await mgr.notify({ title: "Kulo", eventId: "quiet-urgent:forged", topicId: "root" })).toBe(false);
    expect(claims).toEqual(Array.from({ length: 7 }, (_, i) => ({ eventId: id(i + 1), topicId: "root" })));
    expect(showNotification).toHaveBeenCalledOnce();
    expect(showNotification.mock.calls[0]![0]).toMatchObject({ silent: true, eventId: id(1) });
    mgr.dispose();
  });

  it("handles notification rules/coalescing/soundOverride, Dock badges, and boot intent queue", () => {
    vi.useFakeTimers();
    const norm = normalizeDesktopNotificationPayload;
    const np = (title: string, body?: string, extra: Record<string, unknown> = {}) => ({ title, ...(body ? { body } : {}), ...extra });
    eq([
      norm(null), norm({ title: "   " }),
      norm(np("回复\n完成\t!", "整理\r\n文件", { topicId: "topic_1", eventId: "evt-1", dedupeKey: "topic:topic_1", force: true, soundOverride: true })),
      norm(np("Done", undefined, { topicId: "../bad", eventId: "bad id" })),
    ], [
      null, null,
      np("回复 完成 !", "整理 文件", { topicId: "topic_1", eventId: "evt-1", dedupeKey: "topic:topic_1", force: true, soundOverride: true }),
      { title: "Done" },
    ]);
    let [focused, enabled, clock] = [true, true, 10_000];
    const mkNotif = (coalesceMs: number, sound: boolean, onFocusWindow = vi.fn()) => {
      const shown: Array<{ title: string; body?: string; silent: boolean; click: () => void }> = [];
      const mgr = createDesktopNotifications({
        authorize: deliver => deliver(),
        isSupported: () => true, isWindowFocused: () => focused, getPreferences: () => ({ enabled, sound }),
        coalesceMs, soundCooldownMs: 3_000, now: () => clock,
        showNotification: (p, click) => shown.push({ title: p.title, body: p.body, silent: p.silent, click }), onFocusWindow,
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
      is(n1.notify(payload), ret);
      if (exp) mo(shown.at(-1), exp);
    }
    shown[1]!.click();
    expect(onFocusWindow).toHaveBeenCalledWith("t1", "e-1");
    n1.dispose();

    [focused, enabled] = [false, true];
    const { shown: coal, mgr: n2, onFocusWindow: openLatest } = mkNotif(1_000, true);
    const ded = (title: string, body: string, topicId: string, eventId: string) =>
      np(title, body, { topicId, eventId, dedupeKey: `topic:${topicId}` });
    n2.notify(ded("回复", "A", "t1", "e1"));
    adv(400);
    n2.notify(ded("确认", "A·cmd", "t1", "e2"));
    is(coal.length, 0);
    clock += 1_400;
    adv(1_000);
    mo(coal[0], { title: "确认", body: "A·cmd", silent: false });
    coal[0]!.click();
    expect(openLatest).toHaveBeenCalledWith("t1", "e2");
    for (const [dt, p, silent] of [[1_000, ded("回复", "B", "t2", "e3"), true], [3_500, ded("回复", "C", "t3", "e4"), false]] as const) {
      clock += dt;
      n2.notify(p);
      adv(1_000);
      mo(coal.at(-1), { title: p.title, body: p.body, silent });
    }
    n2.dispose();

    eq([[0, 3, 12.8, true, false, -1, Number.NaN, "3"].map(normalizeDesktopBadgeCount), [0, -5, 1, 99, 100].map(formatDockBadgeText)],
      [[0, 3, 12, 1, 0, null, null, null], ["", "", "1", "99", "99+"]]);
    const q = createDesktopIntentQueue();
    const out: DesktopBootIntent[] = [];
    const nOpen = (topicId: string) => ({ type: "notification-open" as const, topicId });
    const nCmd = (command: DesktopAppCommand) => ({ type: "command" as const, command });
    const rev = shouldRevealWindowForCommand;
    eq([q.hasPending(), q.peek(), q.flush((i) => out.push(i))], [false, undefined, false]);
    const rawIntent = nOpen("  topic_safe  ");
    is(q.enqueue(rawIntent), true);
    rawIntent.topicId = "mutated";
    const peeked = q.peek();
    if (peeked?.type === "notification-open") peeked.topicId = "tampered";
    for (const bad of [nOpen(""), nOpen("   "), nOpen("../escape"), { type: "command", command: "focus-composer" }] as unknown as DesktopBootIntent[]) {
      is(q.enqueue(bad), false);
    }
    eq([q.peek(), q.flush((i) => out.push(i)), q.flush((i) => out.push(i)), out], [nOpen("topic_safe"), true, false, [nOpen("topic_safe")]]);
    const event = { ...nOpen("topic_safe"), eventId: "alert:17" };
    is(q.enqueue(event), true);
    is(q.enqueue({ ...event, eventId: "../tamper" }), false);
    eq(q.peek(), event);
    for (let i = 0; i < 25; i++) is(q.enqueue(nOpen(`topic_${i}`)), true);
    is(q.enqueue(nCmd("open-settings")), true);
    const failFn = vi.fn(() => {
      throw new Error("renderer crashed");
    });
    thr(() => q.flush(failFn), "renderer crashed");
    eq([q.hasPending(), q.flush(failFn)], [false, false]);
    q.enqueue(nCmd("new-topic"));
    q.clear();
    is(q.hasPending(), false);
    if (rev("new-topic")) q.enqueue(nCmd("new-topic"));
    if (rev("save-active")) q.enqueue(nCmd("save-active"));
    q.enqueue(nOpen("topic_urgent"));
    const cold: DesktopBootIntent[] = [];
    q.flush((i) => cold.push(i));
    eq(cold, [nOpen("topic_urgent")]);
  });
});

const [O7, W7, O12] = ["http://127.0.0.1:7799", "ws://127.0.0.1:7799/ws/client", "http://127.0.0.1:12345"];
const repoRoot = urlPath("..").replace(/\/$/, "");
const settle = () => new Promise<void>((r) => setImmediate(r));
const mkDir = (prefix: string) => td(prefix, { realpath: false, autoCleanup: false });
const rmTree = (p: string) => rm(p, { recursive: true, force: true });
const waitUntil = (fn: () => unknown | Promise<unknown>, timeoutMs = 10_000) =>
  waitFor(fn, { timeoutMs, intervalMs: 20, retryOnError: true });
const catchErr = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
};
const electronExe = (() => {
  try {
    return j(path.dirname(createRequire(new URL("../packages/desktop/package.json", import.meta.url)).resolve("electron/package.json")), "dist/Electron.app/Contents/MacOS/Electron");
  } catch {
    return "";
  }
})();

describe("desktop runtime config, child-service, and security boundaries", () => {
  it("isolates env, private tokens/ports, options, and idempotent shutdown", async () => {
    const [resP, prep, rPort, sPort, loadOpt, buildEnv] = [
      resolveDesktopRuntimePaths, prepareDesktopRuntime, readDesktopRuntimePort,
      saveDesktopRuntimePort, loadDesktopRuntimeOptions, buildRuntimeEnvironment,
    ];
    const dataDir = td("kulo desktop runtime ");
    const stripped = [
      "SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "KULO_STATE_DIR", "KULO_IDENTITY_DIR", "KULO_PEER_CONFIG",
      "KULO_AUTH_TOKEN", "KULO_HUB_HOST", "KULO_HUB_PORT", "KULO_ENV_TOKENS", "KULO_MODEL",
      "OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "HF_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT", "AWS_PROFILE", "AWS_SECRET_ACCESS_KEY", "RANDOM_SERVICE_API_KEY",
      "PI_CODING_AGENT_DIR", "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE", "NODE_CHANNEL_FD",
    ];
    const kept = {
      PATH: "/usr/bin:/bin", HOME: os.homedir(), HTTPS_PROXY: "http://127.0.0.1:7890",
      NODE_EXTRA_CA_CERTS: "/cert.pem", SSH_AUTH_SOCK: "/var/run/test/Listeners",
    };
    const src = { ...kept, ...Object.fromEntries(stripped.map((k) => [k, "inherited"])) };
    eq([
      buildEnv(src, { dataDir, webDir: "/App/web", viteUrl: "http://127.0.0.1:5174" }),
      src.KULO_STATE_DIR,
    ], [{
      ...kept, KULO_DESKTOP_DATA_DIR: dataDir, KULO_DESKTOP_WEB_DIR: "/App/web",
      KULO_STATE_DIR: j(dataDir, "hub"), KULO_IDENTITY_DIR: j(dataDir, "hub/identity"),
      KULO_PEER_CONFIG: j(dataDir, "peer/connection.json"), KULO_HUB_HOST: "127.0.0.1", KULO_DESKTOP_VITE_URL: "http://127.0.0.1:5174",
    }, "inherited"]);
    const paths = resP(td());
    const tok = prep(paths);
    expect(tok).toMatch(/^[a-f0-9]{64}$/);
    eq([
      prep(paths), prep(resP(td())) !== tok, perm(paths.tokenPath),
      ...[paths.dataDir, paths.stateDir, paths.identityDir, paths.workspaceDir].map(perm),
      fs.readdirSync(paths.dataDir).includes(".env"),
      fs.readdirSync(paths.stateDir).some((n) => n.startsWith(".runtime-token-")),
    ], [tok, true, 0o600, 0o700, 0o700, 0o700, 0o700, false, false]);
    const scratch = td();
    const lnk = j(scratch, "linked");
    ln(dataDir, lnk, "dir");
    thr(() => prep(resP(lnk)), "开发版数据目录不可用");
    const symP = resP(j(scratch, "sym"));
    const outTok = j(scratch, "out-tok");
    writeFile(outTok, "a".repeat(64), 0o644);
    md(symP.stateDir);
    ln(outTok, symP.tokenPath);
    thr(() => prep(symP));
    is(perm(outTok), 0o644);
    const badP = resP(j(scratch, "bad"));
    writeFile(badP.tokenPath, "invalid-sensitive-content");
    const caught = catchErr(() => prep(badP));
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("invalid-sensitive-content");
    const pPaths = resP(j(scratch, "ports"));
    md(pPaths.dataDir);
    is(rPort(pPaths), 0);
    sPort(pPaths, 48765);
    eq([rPort(pPaths), perm(pPaths.portPath)], [48765, 0o600]);
    thr(() => sPort(pPaths, 48766), "端口");
    for (const v of ["0", "65536", "1.5", "invalid", "1\n2", "-1", ""]) {
      fs.writeFileSync(pPaths.portPath, v);
      thr(() => rPort(pPaths), "端口");
    }
    fs.unlinkSync(pPaths.portPath);
    const outPort = j(scratch, "out-port");
    writeFile(outPort, "48765\n", 0o644);
    ln(outPort, pPaths.portPath);
    thr(() => rPort(pPaths));
    is(perm(outPort), 0o644);
    for (const bad of ["relative", "/"]) thr(() => resP(bad));
    const optEnv = { KULO_DESKTOP_DATA_DIR: "/Users/ex/Kulo Dev", KULO_DESKTOP_WEB_DIR: "/Apps/web" };
    eq(loadOpt(optEnv), { dataDir: optEnv.KULO_DESKTOP_DATA_DIR, webDir: optEnv.KULO_DESKTOP_WEB_DIR });
    const rooted = buildEnv(
      { PATH: "/usr/bin", KULO_DESKTOP_APP_ROOT: "/inh", KULO_DESKTOP_SOURCE_ROOT: "/inh-s", KULO_AUTH_TOKEN: "t" },
      { dataDir, appRoot: j(dataDir, "app"), trustedRoot: j(dataDir, "trust"), webDir: j(dataDir, "web"), shellVersion: "0.1.0" },
    );
    eq([loadOpt(rooted), rooted.KULO_DESKTOP_SOURCE_ROOT],
      [{ dataDir, appRoot: j(dataDir, "app"), trustedRoot: j(dataDir, "trust"), webDir: j(dataDir, "web"), shellVersion: "0.1.0" }, undefined]);
    thr(() => loadOpt({ ...rooted, KULO_DESKTOP_APP_ROOT: "rel" }));
    thr(() => buildEnv(src, { dataDir, webDir: "/w", shellVersion: "bad ver" }));
    for (const u of [
      "https://ex.com", "http://localhost:5174", "http://127.0.0.1:5174/x",
      "http://u:s@127.0.0.1:5174", "http://127.0.0.1:5174/?token=s",
    ]) thr(() => loadOpt({ ...optEnv, KULO_DESKTOP_VITE_URL: u }));
    const err = new Error("listener-close-failed");
    const [server, hub] = [{ close: vi.fn().mockRejectedValue(err) }, { close: vi.fn().mockResolvedValue(undefined) }];
    const close = createRuntimeShutdown({ server, hub });
    const first = close();
    is(close(), first);
    await rejO(first, { errors: [err] });
    expect(server.close.mock.invocationCallOrder[0]).toBeLessThan(hub.close.mock.invocationCallOrder[0]!);
    const h2 = { close: vi.fn().mockResolvedValue(undefined) };
    await createRuntimeShutdown({ hub: h2 })();
    is(calls(h2.close), 1);
  });

  it("manages child Node service lifecycle, chrome, CSP, auth boundaries, and dev mode", async () => {
    const startSvc = (src: string, startupTimeoutMs?: number): NodeService<string> => {
      const dir = td("kulo desktop shell ");
      const entry = j(dir, "service.mjs");
      fs.writeFileSync(entry, src);
      const svc = startNodeService<string>({
        nodePath: process.execPath, entry, cwd: dir, env: {}, shutdownTimeoutMs: 1_000,
        ...(startupTimeoutMs ? { startupTimeoutMs } : {}),
        validateReady: (m) => (m && typeof m === "object" && (m as { type?: unknown }).type === "ready" ? "ready" : undefined),
      });
      registerCleanup(() => svc.close());
      return svc;
    };
    const mk = j(td(), "saved");
    const s1 = startSvc(`import fs from "node:fs"\nprocess.send({type:"ready"})\nprocess.on("message",m=>{if(m.type==="shutdown")setTimeout(()=>{fs.writeFileSync(${JSON.stringify(mk)},"saved")\nprocess.exit(0)},20)})`);
    is(await s1.ready, "ready");
    const closing = s1.close();
    is(s1.close(), closing);
    await closing;
    eq([rf(mk), s1.child.exitCode], ["saved", 0]);
    for (const [src, pat, to] of [
      ['process.send({type:"error",message:"Port unavailable"})\nprocess.on("message",()=>process.exit(0))', "Port unavailable", undefined],
      ['process.on("message",()=>process.exit(0))', "启动已取消", undefined],
      ['process.on("message",()=>{})', "启动超时", 80],
    ] as const) {
      const svc = startSvc(src, to);
      const p = rej(svc.ready, pat);
      if (pat !== "启动已取消") await p;
      await svc.close();
      await p;
      if (pat === "启动超时") is(svc.child.exitCode !== null || svc.child.signalCode !== null, true);
    }
    eq([desktopWindowChrome("darwin"), desktopWindowChrome("win32"), desktopWindowChrome("linux")],
      [{ titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } }, {}, {}]);
    const csp = desktopContentSecurityPolicy('<script>alert(1)</script><script src="/assets/app.js"></script>', O7, false);
    const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src "));
    eq([
      csp.includes("'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI='"),
      scriptSrc?.includes("'unsafe-inline'"), csp.includes("'unsafe-eval'"),
      csp.includes("connect-src 'self' ws://127.0.0.1:7799"),
    ], [true, false, false, true]);
    const [mf, cf] = [{ origin: O7 }, { origin: "null" }];
    const preview = `${O7}/api/uploads/att_pub_0123456789012345678901234567890123456789/preview`;
    const base = { webContentsId: 7, frame: mf as { origin: string } | null, url: `${O7}/api/settings`, resourceType: "xhr", method: "GET" };
    const auth = (patch: Record<string, unknown>) => shouldAuthorizeDesktopRequest({ ...base, ...patch }, O7, 7, mf);
    for (const ok of [
      {}, { url: W7 }, { frame: cf, resourceType: "subFrame", url: preview },
      { frame: null, resourceType: "webSocket", initiatorOrigin: O7, url: W7 },
    ]) is(auth(ok), true);
    for (const bad of [
      { webContentsId: 8 }, { webContentsId: undefined }, { url: "http://127.0.0.1:7788/api/settings" },
      { url: "https://ex.com/api/settings" }, { url: `${O7}/assets/app.js` }, { frame: cf },
      { frame: { origin: O7 } }, { frame: null }, { frame: cf, resourceType: "subFrame", url: `${preview}?redirect=x` },
      { frame: cf, resourceType: "subFrame", url: preview, method: "POST" },
      { frame: null, resourceType: "webSocket", initiatorOrigin: "null", url: W7 },
    ]) is(auth(bad), false);
    eq([shouldAuthorizeDesktopRequest(base, O7, 7, undefined), localHttpOrigin(O7)], [false, O7]);
    for (const v of ["https://ex.com", "http://localhost:7799", `${O7}/p`, `${O7}/?token=x`, "http://u:p@127.0.0.1:7799", undefined]) {
      is(localHttpOrigin(v), undefined);
    }
    is(externalHttpUrl("https://ex.com/?q=ok&token=sec&x=sec", "sec"), "https://ex.com/?q=ok");
    const rtok = "a".repeat(64);
    const enc1 = `%61${rtok.slice(1)}`;
    const enc2 = `%2561${rtok.slice(1)}`;
    for (const [raw, want] of [
      [`https://ex.com/?${rtok}=1&q=ok`, "https://ex.com/?q=ok"],
      [`https://ex.com/?${enc1}=1`, "https://ex.com/"],
      [`https://ex.com/?${enc2}=1`, "https://ex.com/"],
      [`https://ex.com/?x=${enc2}&q=ok`, "https://ex.com/?q=ok"],
      ["https://ex.com/?%2574oken=abc&q=ok", "https://ex.com/?q=ok"],
    ] as const) is(externalHttpUrl(raw, rtok), want);
    for (const v of [
      `https://ex.com/p/${enc1}`, `https://ex.com/p/${enc2}`, `https://ex.com/p/%ZZ/${enc1}`,
      `https://ex.com/#${enc1}`, `https://ex.com/#${enc2}`, `https://${rtok}:1@ex.com/`, `https://u:${rtok}@ex.com/`,
    ]) is(externalHttpUrl(v, rtok), undefined);
    for (const v of ["https://ex.com/sec", "file:///etc/passwd", "javascript:alert(1)", "kulo://a", "https://u:p@ex.com"]) {
      is(externalHttpUrl(v, "sec"), undefined);
    }
    const [devRoot, ctrl] = [td("kulo desktop dev "), td("kulo desktop ctrl ", { mode: 0o700 })];
    writeTree(devRoot, { "package.json": '{"name":"kulo-monorepo"}', "packages/desktop/dist/runtime.js": "", "packages/desktop/scripts/dev-server.mjs": "" });
    const args = [`--kulo-dev-root=${devRoot}`, `--kulo-dev-control=${ctrl}`];
    eq([hasDevelopmentModeArgs(args), hasDevelopmentModeArgs([])], [true, false]);
    eq([parseDevelopmentMode(args), parseDevelopmentMode([])], [{ root: fs.realpathSync(devRoot), controlDir: fs.realpathSync(ctrl) }, undefined]);
    thr(() => parseDevelopmentMode(args, { allow: false }), "正式版客户端不支持开发模式参数");
    thr(() => parseDevelopmentMode([args[0]!]));
    ch(ctrl, 0o755);
    thr(() => parseDevelopmentMode(args), "私有目录");
  });
});

describe("desktop file actions, directory picker, and UI failure monitoring", () => {
  it("handles file open/save, symlink guards, HTML/diagram preview, and trusted senders", async () => {
    const id = "att_pub_0123456789012345678901234567890123456789";
    const mkFiles = (name = "季度计划.pptx", mimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation") => {
      const dir = td("kulo desktop files ");
      let conn: DesktopFileConnection | undefined = { url: O12, token: "priv-cred" };
      const bytes = Buffer.from(name.endsWith(".html") ? '<h1>报告</h1><button id="run" onclick="this.textContent=2">1</button>' : "pptx bytes");
      const meta: Record<string, unknown> = { id, name, mimeType, size: bytes.length, kind: "file" };
      const req = vi.fn<typeof fetch>(async (u) => new URL(String(u)).pathname.endsWith("/meta")
        ? new Response(JSON.stringify({ attachment: meta }), { headers: { "content-type": "application/json" } })
        : new Response(bytes, { headers: { "content-length": String(bytes.length) } }));
      const [openPath, openExternal, chooseSavePath] = [
        vi.fn<(f: string) => Promise<string>>(async () => ""),
        vi.fn<(u: string) => Promise<void>>(async () => {}),
        vi.fn<(n: string) => Promise<string | undefined>>(async () => undefined),
      ];
      const svc = createDesktopFileActions({ dataDir: dir, connection: () => conn, fetch: req, openPath, openExternal, showItemInFolder: vi.fn(), chooseSavePath });
      registerCleanup(() => svc.close());
      return {
        dir, bytes, meta, req, openPath, openExternal, chooseSavePath, svc,
        open: (a: unknown = id, m: unknown = "default") => svc.openFile(a, m),
        setConn: (c?: DesktopFileConnection) => (conn = c),
      };
    };
    const f = mkFiles();
    await f.open();
    eq(f.req.mock.calls.map(([u]) => String(u)), [`${O12}/api/uploads/${id}/meta`, `${O12}/api/uploads/${id}`]);
    for (const [, init] of f.req.mock.calls) eq([init?.headers, init?.redirect], [{ Authorization: "Bearer priv-cred" }, "error"]);
    const p1 = f.openPath.mock.calls[0]![0];
    eq([path.basename(p1), perm(path.dirname(p1))], ["季度计划.pptx", 0o700]);
    await fsp.writeFile(p1, "user edits");
    await f.open();
    eq([f.openPath.mock.calls[1]![0] !== p1, await fsp.readFile(p1, "utf8")], [true, "user edits"]);

    const sf = mkFiles();
    is(await sf.svc.saveFile(id), "canceled");
    const dst = j(sf.dir, "saved.pptx");
    sf.chooseSavePath.mockResolvedValue(dst);
    eq([await sf.svc.saveFile(id), await fsp.readFile(dst)], ["saved", sf.bytes]);
    const [orig, lnk] = [j(sf.dir, "orig"), j(sf.dir, "lnk.pptx")];
    writeFile(orig, "keep");
    ln(orig, lnk);
    sf.chooseSavePath.mockResolvedValue(lnk);
    await rej(sf.svc.saveFile(id), "普通文件");
    ln(sf.dir, j(sf.dir, "artifacts"));
    await rej(sf.open(), "缓存目录");

    const hf = mkFiles("交互报告.html", "text/html");
    await hf.open(id, "browser");
    const hUrl = hf.openExternal.mock.calls[0]![0];
    const hRes = await fetch(hUrl);
    const html = await hRes.text();
    const badHost = await new Promise<number | undefined>((res, rj) => {
      httpRequest(hUrl, { headers: { Host: "evil.example" } }, (resp) => {
        resp.resume();
        res(resp.statusCode);
      }).once("error", rj).end();
    });
    eq([
      new URL(hUrl).hostname, new URL(hUrl).port !== "12345", hRes.headers.get("content-security-policy"),
      html.includes('sandbox="allow-scripts allow-forms"'), html.includes("<button "), html.includes("priv-cred"),
      (await fetch(new URL("/api/settings", hUrl))).status, (await fetch(hUrl, { method: "POST" })).status, badHost,
    ], ["127.0.0.1", true, HTML_ARTIFACT_BROWSER_CSP, true, false, false, 404, 404, 404]);
    await hf.svc.close();
    await rej(fetch(hUrl));

    const df = mkFiles("架构图.html", "text/html");
    df.meta.presentation = "diagram";
    await df.open(id, "browser");
    const dRes = await fetch(df.openExternal.mock.calls[0]![0]);
    const dHtml = await dRes.text();
    eq([dRes.headers.get("content-security-policy"), dHtml.includes('sandbox="allow-scripts"'), dHtml.includes("allow-forms"), dHtml.includes("color-scheme:light dark")],
      [HTML_DIAGRAM_BROWSER_CSP, true, false, true]);

    const ef = mkFiles("installer.command", "text/plain");
    for (const v of ["/etc/passwd", "../a.pptx", "https://ex/f", { id }]) await rej(ef.open(v), "文件标识");
    for (const [fx, mode, msg, before] of [
      [ef, "shell", "打开方式"], [ef, "default", "先另存为"], [f, "browser", "先另存为"],
      [f, "default", "默认应用", () => f.openPath.mockResolvedValueOnce("No app")],
      [f, "default", "文件已变化", () => (f.meta.size = (f.meta.size as number) + 1)],
      [f, "default", "后台连接已变化", () => {
        f.meta.size = f.bytes.length;
        f.req.mockImplementationOnce(async () => {
          f.setConn({ url: "http://127.0.0.1:12346", token: "rep" });
          return new Response(JSON.stringify({ attachment: f.meta }));
        });
      }],
      [f, "default", "文件信息无效", () => (f.meta.id = "att_pub_wrong")],
      [f, "default", "文件信息无效", () => Object.assign(f.meta, { id, size: 26 * 1024 * 1024 })],
      [f, "default", "后台尚未就绪", () => f.setConn(undefined)],
    ] as Array<[ReturnType<typeof mkFiles>, string, string, (() => void)?]>) {
      before?.();
      await rej(fx.open(id, mode), msg);
    }

    const ipc = mkIpc(O12);
    is(isTrustedFileActionSender(ipc.ev, ipc.owner, O12), true);
    for (const [s, o] of [
      [{ sender: ipc.wc, senderFrame: { origin: O12 } }, O12], [{ sender: ipc.wc, senderFrame: { origin: "null" } }, O12],
      [{ sender: ipc.wc, senderFrame: null }, O12], [{ sender: {}, senderFrame: ipc.mf }, O12],
      [{ sender: ipc.wc, senderFrame: ipc.mf }, "https://other.ex"],
    ] as const) is(isTrustedFileActionSender(s, ipc.owner, o), false);
  });

  it("handles directory picker paths, timeouts, dedupe, and IPC auth", async () => {
    const preload = rf(j(repoRoot, "packages/desktop/src/preload.cts"));
    has(preload, `"${DESKTOP_PICK_DIRECTORY_CHANNEL}"`);
    expect(preload).toMatch(/import\s+type\s+\{[^}]*\}\s+from\s+"\.\/directory-picker\.js"/);
    expect(preload).not.toMatch(/import\s+(?!type\b)[^\n]*from\s+"\.\/directory-picker\.js"/);
    expect(preload).not.toMatch(/require\(["']\.\/directory-picker(?:\.js|\.cjs)?["']\)/);
    const HOME = "/Users/demo";
    const root = td("kulo-dir-pick-");
    const [nested, readme] = [j(root, "projects/kulo"), j(root, "projects/kulo/README.md")];
    writeFile(readme, "hi");
    const mkPick = (ret: string | undefined, extra: Partial<Parameters<typeof createDesktopDirectoryPicker>[0]> = {}) => {
      const seen: Array<string | undefined> = [];
      const picker = createDesktopDirectoryPicker({
        homeDirectory: () => HOME,
        chooseDirectory: async (d) => (seen.push(d), ret),
        ...extra,
      });
      return { seen, picker, pick: (a?: unknown) => picker.pickDirectory(a) };
    };
    const p = mkPick(nested, { homeDirectory: () => root });
    const dp = (defaultPath: unknown) => ({ defaultPath });
    for (const arg of [
      undefined, {}, ...[undefined, "   ", nested, "~", "~/projects/kulo", j(nested, "missing/c"), j(readme, "c"), "rel/dir"].map(dp),
    ]) is(await p.pick(arg), nested);
    const rN = path.resolve(nested);
    eq(p.seen, [undefined, undefined, undefined, undefined, rN, path.resolve(root), rN, rN, rN, undefined]);
    const winP = mkPick("C:\\Users\\demo\\Code\\App", {
      platform: "win32", homeDirectory: () => "C:\\Users\\demo",
      stat: async (t) => (t === "C:\\Users\\demo\\Code" ? { isDirectory: () => true } : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))),
    });
    eq([await winP.pick(dp("~\\Code\\missing")), winP.seen], ["C:\\Users\\demo\\Code\\App", ["C:\\Users\\demo\\Code"]]);
    const hangP = mkPick(`${HOME}/Projects`, { resolveTimeoutMs: 25, stat: () => new Promise(() => {}) });
    eq([await hangP.pick(dp("/Volumes/Dead/repo")), hangP.seen], [`${HOME}/Projects`, [undefined]]);
    let reply: string | undefined;
    const outP = mkPick(undefined, { chooseDirectory: async () => reply });
    for (const [val, exp] of [[undefined, null], ["", null], [`${HOME}/ Folder With Spaces `, `${HOME}/ Folder With Spaces `]] as const) {
      reply = val;
      is(await outP.pick(), exp);
    }
    for (const bad of ["relative/path", `${HOME}/bad\0path`]) {
      reply = bad;
      await rej(outP.pick(), "目录路径无效");
    }
    const q: Array<(v: string | undefined) => void> = [];
    const choose = vi.fn(() => new Promise<string | undefined>((r) => q.push(r)));
    const sfP = mkPick(undefined, { chooseDirectory: choose });
    const p1 = sfP.pick();
    is(sfP.pick(dp(undefined)), p1);
    for (const bad of [null, "s", 1, [], new Date(), { extra: true }, dp(42), dp("/bad\np"), dp(`/${"a".repeat(9000)}`)]) {
      await rej(sfP.pick(bad), /参数无效|路径无效/);
    }
    await waitFor(() => q.length > 0);
    q.shift()!(`${HOME}/Moco`);
    eq([await p1, calls(choose)], [`${HOME}/Moco`, 1]);
    const p2 = sfP.pick();
    await waitFor(() => q.length > 0);
    q.shift()!(undefined);
    is(await p2, null);
    const ipc = mkIpc(O7);
    configureDesktopDirectoryPickerHandlers({ ipc: ipc.ipc as never, picker: mkPick(`${HOME}/Moco`).picker, owner: () => ipc.owner, rendererOrigin: () => O7 });
    const handler = ipc.map.get(DESKTOP_PICK_DIRECTORY_CHANNEL)!;
    thr(() => handler({ sender: ipc.wc, senderFrame: { origin: "https://evil.example" } } as never), "无法从此页面选择本机目录");
    thr(() => handler(ipc.ev, {}, "extra"), "目录选择参数无效");
    is(await handler(ipc.ev), `${HOME}/Moco`);
  });

  it("monitors UI console failures in world 999 with nav, coalescing, and invalidation guards", async () => {
    type ConEvt = { level: string; sourceId: string; frame: { origin: string } };
    type Check = { world: number; scripts: { code: string }[]; resolve: (v: unknown) => void; reject: (e: Error) => void };
    const mkH = () => {
      const flags = { booting: false, quitting: false, destroyed: false, origin: O7 as string | undefined };
      let onCon!: (d: ConEvt) => void;
      let onNav!: (d: { isMainFrame: boolean; isSameDocument: boolean }) => void;
      const checks: Check[] = [];
      const contents = {
        mainFrame: { origin: O7 }, isDestroyed: () => flags.destroyed,
        on(ev: string, fn: unknown) {
          if (ev === "console-message") onCon = fn as typeof onCon;
          else if (ev === "did-start-navigation") onNav = fn as typeof onNav;
        },
        executeJavaScriptInIsolatedWorld: (world: number, scripts: { code: string }[]) =>
          new Promise<unknown>((resolve, reject) => checks.push({ world, scripts, resolve, reject })),
      } satisfies DesktopUiFailureContents;
      const [failStartup, recover, checkFailed] = [vi.fn(), vi.fn(async () => {}), vi.fn()];
      configureDesktopUiFailureHandler({
        contents, rendererOrigin: () => flags.origin, isBooting: () => flags.booting,
        isQuitting: () => flags.quitting, failStartup, recover, checkFailed,
      });
      return {
        flags, contents, checks, failStartup, recover, checkFailed,
        emit: (o: Record<string, unknown> = {}) => onCon({ level: "error", sourceId: `${O7}/assets/app.js`, frame: contents.mainFrame, ...o }),
        native: (d: ConEvt) => onCon(d),
        nav: (isMainFrame: boolean, isSameDocument: boolean) => onNav({ isMainFrame, isSameDocument }),
        done: async (i: number, v: unknown, reject = false) => {
          if (reject) checks[i]!.reject(new Error(String(v)));
          else checks[i]!.resolve(v);
          await settle();
        },
      };
    };
    const st = mkH();
    st.flags.booting = true;
    st.emit();
    await st.done(0, true);
    expect(st.failStartup).toHaveBeenCalledWith(oc({ message: "界面脚本错误后未能继续显示。" }));
    is(calls(st.recover), 0);

    const f = mkH();
    for (const level of ["verbose", "info", "warning", "3"]) f.emit({ level });
    f.emit({ frame: { origin: O7 } });
    for (const sourceId of [
      "https://ex/a.js", "http://127.0.0.1:7800/a.js", "http://localhost:7799/a.js",
      "file:///a.js", "", "/a.js", "http://u:p@127.0.0.1:7799/a.js",
    ]) f.emit({ sourceId });
    for (const o of [undefined, "https://ex", "http://localhost:7799", `${O7}/p`, "http://u:p@127.0.0.1:7799"]) {
      f.flags.origin = o;
      f.contents.mainFrame.origin = o ?? "null";
      f.emit({ sourceId: `${o ?? ""}/a.js` });
    }
    is(f.checks.length, 0);

    const c = mkH();
    c.emit();
    c.emit();
    is(c.checks.length, 1);
    await c.done(0, false);
    c.emit();
    await c.done(1, "true");
    is(calls(c.recover), 0);
    c.emit();
    await c.done(2, true);
    c.emit();
    eq([c.checks.length, calls(c.recover)], [3, 1]);

    const n = mkH();
    n.emit();
    n.nav(true, false);
    n.emit();
    await n.done(0, true);
    is(calls(n.recover), 0);
    n.nav(false, false);
    n.nav(true, true);
    await n.done(1, true);
    is(calls(n.recover), 1);

    for (const inv of [
      (x: ReturnType<typeof mkH>) => (x.flags.quitting = true),
      (x: ReturnType<typeof mkH>) => (x.flags.destroyed = true),
      (x: ReturnType<typeof mkH>) => (x.flags.origin = "http://127.0.0.1:7800"),
      (x: ReturnType<typeof mkH>) => (x.contents.mainFrame = { origin: O7 }),
      (x: ReturnType<typeof mkH>) => (x.contents.mainFrame.origin = "http://127.0.0.1:7800"),
    ]) {
      const x = mkH();
      x.emit();
      inv(x);
      await x.done(0, true);
      eq([calls(x.recover), calls(x.failStartup)], [0, 0]);
    }
    const errF = mkH();
    errF.emit();
    await errF.done(0, "diag", true);
    expect(errF.checkFailed).toHaveBeenCalledExactlyOnceWith();
    errF.emit();
    errF.nav(true, false);
    await errF.done(1, "stale", true);
    is(calls(errF.checkFailed), 1);

    const w = mkH();
    const details = { level: "error", frame: w.contents.mainFrame, sourceId: `${O7}/assets/app.js?secret=priv` };
    const throwUnread = () => {
      throw new Error("unread");
    };
    Object.defineProperty(details, "message", { get: throwUnread });
    Object.defineProperty(details, "stack", { get: throwUnread });
    w.native(details);
    const code = w.checks[0]!.scripts[0]!.code;
    eq([w.checks[0]!.world, code.length < 512, code.includes('document.getElementById("root")'), code.includes("priv")],
      [999, true, true, false]);
    expect(code).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|fetch\(|\.message|\.stack/);
  });

  it("logs sanitized renderer errors and reloads once before escalating post-boot blank screens to rollback", async () => {
    type ConEvt = { level: string; sourceId: string; lineNumber?: number; message?: string; frame: { origin: string } };
    type Check = { resolve: (v: unknown) => void };
    let nowMs = 100_000;
    const mk = (reloadImpl?: () => void | Promise<unknown>) => {
      const flags = { booting: false, quitting: false, destroyed: false, origin: O7 as string | undefined };
      let onCon!: (d: ConEvt) => void;
      let onNav!: (d: { isMainFrame: boolean; isSameDocument: boolean }) => void;
      const checks: Check[] = [];
      const logs: string[] = [];
      const contents = {
        mainFrame: { origin: O7 }, isDestroyed: () => flags.destroyed,
        on(ev: string, fn: unknown) {
          if (ev === "console-message") onCon = fn as typeof onCon;
          else if (ev === "did-start-navigation") onNav = fn as typeof onNav;
        },
        executeJavaScriptInIsolatedWorld: () => new Promise<unknown>((resolve) => checks.push({ resolve })),
      } satisfies DesktopUiFailureContents;
      const [failStartup, recover, checkFailed] = [vi.fn(), vi.fn(async () => {}), vi.fn()];
      const reload = vi.fn(reloadImpl ?? (() => {}));
      configureDesktopUiFailureHandler({
        contents, rendererOrigin: () => flags.origin, isBooting: () => flags.booting, isQuitting: () => flags.quitting,
        failStartup, recover, checkFailed, reload, runtimeReloadCooldownMs: 60_000, now: () => nowMs, onErrorLog: (s) => logs.push(s),
      });
      return {
        flags, checks, logs, failStartup, recover, reload,
        emit: (o: Partial<ConEvt> = {}) => onCon({ level: "error", sourceId: `${O7}/assets/settings.js?token=topsecret`, lineNumber: 42, message: "TypeError: boom\nat http://127.0.0.1:7799/assets/settings.js?secret=hide:42", frame: contents.mainFrame, ...o }),
        nav: () => onNav({ isMainFrame: true, isSameDocument: false }),
        done: async (i: number, v: unknown) => { checks[i]!.resolve(v); await settle(); },
      };
    };

    const rt = mk();
    rt.emit();
    await rt.done(0, true);
    eq([calls(rt.reload), calls(rt.recover), calls(rt.failStartup)], [1, 0, 0]);
    expect(rt.logs[0]).toContain("[界面脚本错误] /assets/settings.js:42 TypeError: boom");
    expect(rt.logs.join("\n")).not.toContain("topsecret");
    expect(rt.logs.join("\n")).not.toContain("hide");

    // Repeated blank within cooldown window escalates to rollback recovery.
    rt.nav();
    nowMs += 5_000;
    rt.emit({ message: "TypeError: crash loop" });
    await rt.done(1, true);
    eq([calls(rt.reload), calls(rt.recover)], [1, 1]);
    expect(rt.recover).toHaveBeenCalledWith("界面脚本错误后未能继续显示。");

    // After cooldown elapses, an isolated blank reloads in-place again.
    rt.nav();
    nowMs += 65_000;
    rt.emit({ message: "TypeError: later glitch" });
    await rt.done(2, true);
    eq([calls(rt.reload), calls(rt.recover)], [2, 1]);

    // Boot-time blank always fails startup immediately without attempting reload.
    const boot = mk();
    boot.flags.booting = true;
    boot.emit({ message: "SyntaxError: broken bundle" });
    await boot.done(0, true);
    eq([calls(boot.failStartup), calls(boot.reload), calls(boot.recover)], [1, 0, 0]);

    // Rejected reload falls back to rollback recovery.
    const rejReload = mk(() => Promise.reject(new Error("nav-failed")));
    rejReload.emit();
    await rejReload.done(0, true);
    eq([calls(rejReload.reload), calls(rejReload.recover)], [1, 1]);

    // Burst cap prevents log flooding.
    const burst = mk();
    for (let i = 0; i < 30; i++) burst.emit({ message: `err-${i}` });
    is(burst.logs.length, 20);
  });

  it.runIf(process.platform === "darwin" && Boolean(electronExe) && ex(electronExe))(
    "detects uncaught same-origin blank page in a real hidden Electron window",
    async () => {
      const root = td("kulo-ui-electron-");
      const compiled = ts.transpileModule(rf(fileURLToPath(new URL("../packages/desktop/src/ui-failure.ts", import.meta.url))), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
      });
      const entry = j(root, "main.cjs");
      const script = `const { app, BrowserWindow } = require('electron'), fs = require('node:fs'), path = require('node:path'), http = require('node:http'), { EventEmitter, once } = require('node:events'), { configureDesktopUiFailureHandler } = require('./ui-failure.cjs')
const prof = path.join(__dirname, 'profile'), sess = path.join(prof, 'chromium'); fs.mkdirSync(sess, { recursive: true, mode: 0o700 })
app.setName('Kulo UI Failure Regression'); app.setPath('userData', prof); app.setPath('sessionData', sess)
let win, srv, out = (v, c) => { console.log('KULO_UI_TEST:' + JSON.stringify(v)); app.exit(c) }, wd = setTimeout(() => out({ ok: false }, 1), 15000)
const wipe = 'document.getElementById("root").replaceChildren()\\nthrow new Error(', js = { '/nf.js': 'console.error("nf")', '/ch.js': 'throw new Error("ch")', '/f.js': wipe + '"f")', '/s.js': wipe + '"s")' }
const pg = (b) => '<html><body>' + b + '</body></html>', html = { '/ch.html': pg('<script src="/ch.js"></script>'), '/s.html': pg('<div id="root"><main>i</main></div><script src="/s.js"></script>'), '/': pg('<div id="root"><main>ready</main></div>') }
async function main() {
  srv = http.createServer((q, r) => { const p = new URL(q.url, 'http://127.0.0.1').pathname; r.setHeader('Cache-Control', 'no-store'); r.setHeader('Content-Type', js[p] ? 'application/javascript' : 'text/html'); r.end(js[p] || html[p] || html['/']) })
  await new Promise((res, rj) => srv.once('error', rj).listen(0, '127.0.0.1', res))
  const origin = 'http://127.0.0.1:' + srv.address().port; await app.whenReady(); app.dock?.hide()
  win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } })
  const c = win.webContents, ev = new EventEmitter(), worlds = [], reasons = []; let booting = true, recovered = 0, startupFailed = 0, checks = 0, checkFailures = 0
  configureDesktopUiFailureHandler({
    contents: { get mainFrame() { return c.mainFrame }, isDestroyed: () => c.isDestroyed(), on: (n, l) => c.on(n, l), executeJavaScriptInIsolatedWorld(w, code) { checks++; worlds.push(w); return c.executeJavaScriptInIsolatedWorld(w, code).then((v) => (ev.emit('checked', v), v)) } },
    rendererOrigin: () => origin, isBooting: () => booting, isQuitting: () => false,
    failStartup(e) { startupFailed++; reasons.push(e.message); ev.emit('startup-failure') }, async recover(m) { recovered++; reasons.push(m); ev.emit('recovered') }, checkFailed() { checkFailures++ },
  })
  const onCon = (suf) => new Promise((res) => { const l = (d) => { if (!d.sourceId.endsWith(suf)) return; c.off('console-message', l); res({ mainFrame: d.frame === c.mainFrame, origin: d.frame.origin }) }; c.on('console-message', l) })
  const inject = (tag, par, src) => c.executeJavaScript(\`Object.assign(document.\${par}.appendChild(document.createElement('\${tag}')),{src:\${JSON.stringify(src)}})\`)
  await c.loadURL(origin + '/'); booting = false
  const [[nfBlank], nfDet] = await Promise.all([once(ev, 'checked'), onCon('/nf.js'), inject('script', 'head', '/nf.js')])
  await new Promise(setImmediate); const preChild = checks
  const [chDet] = await Promise.all([onCon('/ch.js'), inject('iframe', 'body', '/ch.html')])
  await new Promise(setImmediate); const childChecks = checks - preChild
  const [, fDet] = await Promise.all([once(ev, 'recovered'), onCon('/f.js'), inject('script', 'head', '/f.js')])
  const rootAfterFatal = await c.executeJavaScript('document.getElementById("root").childElementCount')
  booting = true; await Promise.all([once(ev, 'startup-failure'), c.loadURL(origin + '/s.html')])
  return { ok: true, recovered, startupFailed, checks, checkFailures, nfBlank, childChecks, rootAfterFatal, worldsOk: worlds.every((w) => w === 999), reasonsOk: reasons.every((m) => m === '界面脚本错误后未能继续显示。'), sameOriginMainFrame: fDet.mainFrame && fDet.origin === origin && nfDet.mainFrame, childIgnored: !chDet.mainFrame, isolated: fs.realpathSync(app.getPath('userData')) === fs.realpathSync(prof) && fs.realpathSync(app.getPath('sessionData')) === fs.realpathSync(sess), hidden: !win.isVisible() }
}
main().then(async (r) => { clearTimeout(wd); if (win && !win.isDestroyed()) win.destroy(); srv.closeAllConnections(); await new Promise((res) => srv.close(res)); out(r, 0) }, (e) => { clearTimeout(wd); out({ ok: false, error: e.message }, 1) })`;
      writeTree(root, { "main.cjs": script, "ui-failure.cjs": compiled.outputText });
      md(j(root, "home"));
      md(j(root, "tmp"));
      const res = await execFileAsync(electronExe, [entry], {
        cwd: root, timeout: 20_000, maxBuffer: 256 * 1024,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: j(root, "home"), TMPDIR: j(root, "tmp"), LANG: "en_US.UTF-8" },
      });
      const line = res.stdout.split("\n").find((v) => v.startsWith("KULO_UI_TEST:"));
      expect(line, res.stderr.slice(-4000)).toBeDefined();
      eq(JSON.parse(line!.slice("KULO_UI_TEST:".length)), {
        ok: true, recovered: 1, startupFailed: 1, checks: 3, checkFailures: 0, nfBlank: false, childChecks: 0,
        rootAfterFatal: 0, worldsOk: true, reasonsOk: true, sameOriginMainFrame: true, childIgnored: true, isolated: true, hidden: true,
      });
    },
    25_000,
  );
});

describe("desktop runtime with real Node backend", () => {
  type ReadyMsg = { type: "ready"; url: string; token: string };
  type IpcMsg = { type?: unknown; url?: unknown; token?: unknown; message?: unknown };
  type Fault = "uncaughtException" | "unhandledRejection";
  type Rt = ReturnType<typeof startRuntime>;
  type DevicesResp = { role?: string; hubName?: string; currentDeviceId?: string; currentDeviceKnown?: boolean; canSwitchRole?: boolean; hubError?: string; devices?: Array<Record<string, unknown>> };

  let [sharedDir, tsconfigPath, sharedWebDir] = ["", "", ""];
  const tsxImport = createRequire(import.meta.url).resolve("tsx");
  const runtimeTs = fileURLToPath(new URL("./helpers/desktop-runtime.ts", import.meta.url));
  const runtimeDist = fileURLToPath(new URL("../packages/desktop/dist/runtime.js", import.meta.url));
  const lanIp = Object.values(os.networkInterfaces()).flat().find((e) => e && !e.internal && e.family === "IPv4")?.address;
  const getDevs = async (api: HubApiClient) => (await api.get<DevicesResp>("/api/devices")).data;
  const roleState = async (api: HubApiClient, id: string) => (await api.get<Record<string, unknown>>(`/api/devices/role-transition?id=${id}`)).data;
  const sendJson = (r: http.ServerResponse, body: string, code = 200) => r.writeHead(code, { "content-type": "application/json" }).end(body);

  beforeAll(() => {
    sharedDir = mkDir("kulo-rt-shared-");
    sharedWebDir = j(sharedDir, "web");
    tsconfigPath = j(sharedDir, "runtime-tsconfig.json");
    writeFile(j(sharedWebDir, "index.html"), "<!doctype html><title>Kulo desktop test</title>");
    writeJson(tsconfigPath, {
      compilerOptions: {
        baseUrl: `${repoRoot}/`,
        paths: Object.fromEntries(["hub", "env", "protocol"].map((n) => [`@kulo/${n}`, [j(repoRoot, `packages/${n}/src/index.ts`)]])),
      },
    });
  });
  afterAll(() => {
    if (sharedDir) rmTree(sharedDir);
  });

  async function startMockRemote(onReq: http.RequestListener, wsPath?: string) {
    const server = http.createServer(onReq);
    const wss = new WebSocketServer({ server, ...(wsPath ? { path: wsPath } : {}) });
    const state = { pings: 0, connected: false };
    wss.on("connection", (ws) => {
      ws.on("ping", () => (state.pings += 1));
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString("utf8")) as { type?: string; envId?: string };
        if (m.type === "env.register") {
          state.connected = true;
          ws.send(JSON.stringify({ type: "hub.registered", envId: m.envId }));
        }
      });
    });
    const port = await listenServer(server, 0, "127.0.0.1", false);
    const close = async () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((res) => server.close(() => res()));
    };
    return { url: `http://127.0.0.1:${port}`, state, close };
  }

  function startRuntime(existingDataDir?: string, fault?: Fault, freshStore = false) {
    const owned: string[] = [];
    const mk = (p: string) => {
      const d = mkDir(p);
      owned.push(d);
      return d;
    };
    const dataDir = existingDataDir ?? mk("kulo desktop runtime ");
    const [outsideDir, cwd] = [mk("kulo-rt-out-"), mk("kulo-rt-cwd-")];
    writeFile(j(cwd, ".env"), [
      `KULO_STATE_DIR=${outsideDir}`, `KULO_IDENTITY_DIR=${j(outsideDir, "identity")}`,
      "KULO_AUTH_TOKEN=inherited-management-token", "KULO_MODEL=inherited-model", "OPENAI_API_KEY=inherited-model-key",
    ].join("\n"));
    const execArgv = ["--import", tsxImport];
    if (fault) {
      const body = fault === "uncaughtException" ? "queueMicrotask(()=>{throw e})" : "Promise.reject(e)";
      const preload = `process.on("message",m=>{if(m?.type!=="test-runtime-failure")return\nconst e=new Error("intentional backend failure "+m.token)\n${body}})`;
      execArgv.push("--import", `data:text/javascript,${encodeURIComponent(preload)}`);
    }
    const child = fork(runtimeTs, freshStore ? ["--fresh-test-store"] : [], {
      execPath: process.execPath, execArgv, cwd, stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env, TSX_TSCONFIG_PATH: tsconfigPath, KULO_DESKTOP_DATA_DIR: dataDir,
        KULO_DESKTOP_WEB_DIR: sharedWebDir, KULO_STATE_DIR: outsideDir,
        KULO_AUTH_TOKEN: "inherited-management-token", OPENAI_API_KEY: "inherited-model-key",
      },
    });
    let output = "";
    const addOut = (c: Buffer) => (output += c.toString());
    child.stdout?.on("data", addOut);
    child.stderr?.on("data", addOut);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) =>
      child.once("exit", (code, signal) => res({ code, signal })),
    );
    const [errors, def] = [[] as string[], createDeferred<ReadyMsg>()];
    const timer = setTimeout(() => def.reject(new Error("Desktop runtime did not become ready.")), 25_000);
    const fail = (e: Error) => {
      clearTimeout(timer);
      def.reject(e);
    };
    child.once("error", fail);
    child.once("exit", () => fail(new Error("Desktop runtime exited before becoming ready.")));
    child.on("message", (m: unknown) => {
      if (!m || typeof m !== "object") return;
      const v = m as IpcMsg;
      if (v.type === "error") {
        errors.push(String(v.message));
        fail(new Error("Desktop runtime reported a startup error."));
      }
      if (v.type === "ready" && typeof v.url === "string" && typeof v.token === "string") {
        clearTimeout(timer);
        def.resolve(v as ReadyMsg);
      }
    });
    const stopClean = async () => {
      child.send({ type: "shutdown" });
      eq(await exited, { code: 0, signal: null });
    };
    const cleanup = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
      for (const d of owned) rmTree(d);
    };
    return { child, dataDir, outsideDir, ready: def.promise, exited, errors, output: () => output, stopClean, cleanup };
  }

  async function withRt<T>(fn: (rt: Rt) => Promise<T>, dataDir?: string, fault?: Fault) {
    const rt = startRuntime(dataDir, fault);
    try {
      return await fn(rt);
    } finally {
      await rt.cleanup();
    }
  }

  const withReady = <T>(
    fn: (ctx: { rt: Rt; r: ReadyMsg; api: HubApiClient; paths: ReturnType<typeof resolveDesktopRuntimePaths> }) => Promise<T>,
    dataDir?: string,
    fault?: Fault,
  ) => withRt(async (rt) => {
    const r = await rt.ready;
    return fn({ rt, r, api: createHubApiClient(r.url, r.token), paths: resolveDesktopRuntimePaths(rt.dataDir) });
  }, dataDir, fault);

  function prepPeerDir(prefix: string, cfg: Parameters<typeof makePeerConfig>[0]) {
    const dir = mkDir(prefix);
    const paths = resolveDesktopRuntimePaths(dir);
    prepareDesktopRuntime(paths);
    savePeerConfig(makePeerConfig({ rootDir: paths.workspaceDir, ...cfg }), paths.peerConfigPath);
    return { dir, paths, rm: () => rmTree(dir) };
  }

  it.concurrent.each(["shutdown", "disconnect"] as const)("starts isolated and exits on IPC %s", (action) =>
    withReady(async ({ rt, r, api, paths }) => {
      const origin = new URL(r.url);
      eq([
        origin.protocol, origin.hostname, Number(origin.port) > 0, r.token !== "inherited-management-token",
        /^[a-f0-9]{64}$/.test(r.token), rf(paths.tokenPath), perm(paths.tokenPath), perm(paths.identityDir),
        ex(j(paths.stateDir, "kulo.sqlite")), fs.readdirSync(rt.outsideDir),
      ], ["http:", "127.0.0.1", true, true, true, r.token, 0o600, 0o700, true, []]);
      has((await api.get("/", { token: null })).text, "Kulo desktop test");
      eq([
        (await api.get<{ blocks: { model: { value: { defaultModel: string } } } }>("/api/settings")).data.blocks.model.value.defaultModel,
        (await api.get<{ directory: string }>("/api/identity/files")).data.directory,
        (await api.get("/api/envs/local/system-permissions")).status !== 409,
      ], ["", paths.identityDir, true]);
      const devs = await getDevs(api);
      mo(devs, { hubName: os.hostname(), currentDeviceId: "local", currentDeviceKnown: true });
      mo(devs.devices?.[0], { id: "local", name: os.hostname() });
      if (action === "shutdown") rt.child.send({ type: "shutdown" });
      else rt.child.disconnect();
      eq([await rt.exited, rt.output().includes(r.token), rt.output().includes("inherited-model-key")],
        [{ code: 0, signal: null }, false, false]);
      await rej(fetch(`${r.url}/api/health`));
    }), 30_000);

  it("recovers encrypted desktop data through the private unlock channel and reopens silently", () =>
    withReady(async ({ rt, r, api }) => {
      const prefs = "/api/collaboration/preferences";
      is((await api.put(prefs, { revision: 0, text: "before restart" })).status, 200);
      const request = async (action: string, body: string | Uint8Array) => fetch(new URL("/api/data/key/" + action, r.url), {
        method: "POST", headers: { authorization: "Bearer " + r.token,
          "content-type": typeof body === "string" ? "application/json" : "application/octet-stream" }, body,
      });
      const { data: initial } = await api.get<{ version: string }>("/api/data/status");
      const downloaded = await request("start", JSON.stringify({ rotate: false, version: initial.version }));
      is(downloaded.status, 200);
      const bytes = new Uint8Array(await downloaded.arrayBuffer());
      const path = j(rt.outsideDir, "desktop.kulokey");
      fs.writeFileSync(path, bytes, { mode: 0o600 });
      try { is((await request("confirm", bytes)).status, 200); }
      finally { bytes.fill(0); }
      await rt.stopClean();
      for (const expected of [[false, true], []]) {
        const next = startRuntime(rt.dataDir, undefined, true);
        const prompts: boolean[] = [];
        next.child.on("message", (m: { type?: string; id: number; failed: boolean }) => {
          if (m.type !== "data-unlock") return;
          prompts.push(m.failed);
          const choice = prompts.length > expected.length ? { action: "exit" }
            : { action: "file", path: prompts.length === 1 ? path + ".missing" : path };
          next.child.send({ type: "data-unlock-response", id: m.id, choice });
        });
        try {
          const ready = await next.ready;
          eq(prompts, expected);
          const restored = createHubApiClient(ready.url, ready.token);
          mo((await restored.get(prefs)).data, { text: "before restart" });
          await next.stopClean();
          is(next.output().includes(path), false);
        } finally { await next.cleanup(); }
      }
    }), 60_000);

  it.concurrent("reuses loopback origin/token on restart and toggles LAN join installer", () =>
    withReady(async ({ rt: r1, r: ready1, api: api1, paths }) => {
      const port = Number(new URL(ready1.url).port);
      const lanUrl = lanIp ? `http://${lanIp}:${port}/connect/install.sh` : undefined;
      if (lanUrl) {
        await rej(fetch(lanUrl));
        is((await api1.patch("/api/devices", { enabled: true })).status, 200);
        await waitUntil(async () => {
          const res = await fetch(lanUrl).catch(() => undefined);
          return res?.status === 200 && (await res.text()).startsWith("#!/bin/sh");
        }, 5_000);
      }
      await r1.stopClean();
      await withReady(async ({ rt: r2, r: ready2, api: api2 }) => {
        eq([ready2.url, ready2.token, readDesktopRuntimePort(paths)], [ready1.url, ready1.token, port]);
        if (lanUrl) {
          const res = await fetch(lanUrl);
          eq([res.status, (await res.text()).includes("/connect/peer.mjs")], [200, true]);
          is((await api2.patch("/api/devices", { enabled: false })).status, 200);
          await waitUntil(async () => {
            try {
              await fetch(lanUrl);
              return false;
            } catch {
              const loc = await api2.get<{ enabled?: boolean }>("/api/devices").catch(() => undefined);
              return loc?.ok === true && loc.data.enabled === false;
            }
          }, 5_000);
        }
        await r2.stopClean();
      }, r1.dataDir);
    }), 35_000);

  it.concurrent("restores Hub after slow peer fails and retries consumed invite on same port", async () => {
    let [target, pairCalls, topics, rtDir] = ["", 0, undefined as http.ServerResponse | undefined, ""];
    const remote = await startMockRemote((req, res) => {
      if (req.url === "/api/devices/pair") {
        sendJson(res, JSON.stringify(makePeerConfig({ name: "Temp", deviceId: "readiness-peer", hubUrl: target, clientToken: "c-tok", envToken: "e-tok", rootDir: rtDir })), ++pairCalls === 1 ? 200 : 401);
      } else if (req.url === "/api/topics" && req.headers.authorization === "Bearer c-tok") topics = res;
      else res.writeHead(404).end();
    });
    target = remote.url;
    try {
      await withReady(async ({ rt, api, paths }) => {
        rtDir = rt.dataDir;
        const join = async () => {
          const res = await api.post<{ id: string }>("/api/devices/join", { input: target, token: "single-use-test-readiness-invite" });
          is(res.status, 202);
          return res.data.id;
        };
        const first = await join();
        await waitUntil(() => Boolean(topics), 8_000);
        eq([await roleState(api, first), ex(paths.peerConfigPath)], [oc({ status: "switching" }), false]);
        topics!.writeHead(503).end();
        topics = undefined;
        await waitUntil(async () => {
          const s = await roleState(api, first);
          return s.status === "failed" && String(s.error).includes("已恢复本机独立运行");
        }, 8_000);
        mo(await getDevs(api), { role: "hub", currentDeviceId: "local" });
        const retry = await join();
        await waitUntil(() => Boolean(topics), 8_000);
        sendJson(topics!, '{"items":[]}');
        await waitUntil(async () => (await roleState(api, retry)).status === "ready", 8_000);
        eq([ex(paths.peerConfigPath), pairCalls], [true, 1]);
        await rt.stopClean();
      });
    } finally {
      await remote.close();
    }
  }, 40_000);

  it.concurrent("fails on occupied saved port and preserves saved port", async () => {
    const dataDir = mkDir("kulo-rt-occ-");
    const srv = createServer();
    const port = await listenServer(srv, 0, "127.0.0.1", false);
    const paths = resolveDesktopRuntimePaths(dataDir);
    saveDesktopRuntimePort(paths, port);
    try {
      await withRt(async (rt) => {
        await rej(rt.ready, "startup error");
        has(rt.errors.join("\n"), "EADDRINUSE");
        eq([await rt.exited, readDesktopRuntimePort(paths)], [{ code: 1, signal: null }, port]);
      }, dataDir);
    } finally {
      rmTree(dataDir);
      await new Promise<void>((res) => srv.close(() => res()));
    }
  }, 30_000);

  it.concurrent.each(["uncaughtException", "unhandledRejection"] as const)("cleans up after %s without token leak", (fault) =>
    withReady(async ({ rt, r }) => {
      const reported = new Promise<string>((res) => rt.child.on("message", (m: unknown) => {
        if (m && typeof m === "object" && (m as IpcMsg).type === "error") res(String((m as IpcMsg).message));
      }));
      rt.child.send({ type: "test-runtime-failure", token: r.token });
      const msg = await reported;
      eq([msg.includes("intentional backend failure"), msg.includes(r.token), await rt.exited, rt.output().includes(r.token)],
        [true, false, { code: 1, signal: null }, false]);
      await rej(fetch(`${r.url}/api/health`));
    }, undefined, fault), 30_000);

  it.concurrent("starts in Peer mode without local DB and hot-switches to Hub on leave", async () => {
    const peer = prepPeerDir("kulo-rt-peer-", {
      hubUrl: "http://127.0.0.1:9", deviceId: "dev-desktop-peer", name: "DesktopPeer",
      envToken: "peer-env-sec", clientToken: "peer-cli-sec",
    });
    try {
      await withReady(async ({ rt, api, paths }) => {
        is(ex(j(paths.stateDir, "kulo.sqlite")), false);
        has((await api.get("/", { token: null })).text, "Kulo desktop test");
        const peerDev = await getDevs(api);
        eq([peerDev, Boolean(peerDev.hubError)], [oc({ role: "joined", canSwitchRole: true }), true]);
        const leaveRes = await api.post<{ id: string; targetRole: string; status: string }>("/api/devices/leave");
        mo(leaveRes, { status: 202, data: { targetRole: "hub", status: "switching" } });
        await waitUntil(async () => {
          const d = await getDevs(api);
          return d.role === "hub" && d.currentDeviceId === "local" && (await roleState(api, leaveRes.data.id)).status === "ready";
        });
        eq([ex(paths.peerConfigPath), ex(j(paths.stateDir, "kulo.sqlite"))], [false, true]);
        await rt.stopClean();
        eq([rt.output().includes("peer-env-sec"), rt.output().includes("peer-cli-sec")], [false, false]);
      }, peer.dir);
    } finally {
      peer.rm();
    }
  }, 30_000);

  it.concurrent("joins a live remote Host and probes Peer WebSocket on system-resume IPC", async () => {
    const remote = await startMockRemote((_q, r) => sendJson(r, '{"items":[]}'), "/ws/env");
    const peer = prepPeerDir("kulo-rt-res-", { hubUrl: remote.url, deviceId: "dev-resume" });
    try {
      await withReady(async ({ rt }) => {
        await waitUntil(() => remote.state.connected);
        is(remote.state.pings, 0);
        rt.child.send({ type: "system-resume" });
        await waitUntil(() => remote.state.pings >= 1, 5_000);
        await rt.stopClean();
      }, peer.dir);
    } finally {
      peer.rm();
      await remote.close();
    }
    if (!lanIp) return;
    const hostFx = await createHubFixture({
      prefix: "kulo-rt-host-", autoCleanup: false, enableLocalEnv: false,
      config: { host: "0.0.0.0", authToken: HUB_TEST_ADMIN_TOKEN },
    });
    const hostSrv = await startKuloHubServer(hostFx.hub, { host: "0.0.0.0", port: 0 });
    try {
      await withReady(async ({ rt, api }) => {
        const hApi = createHubApiClient(hostSrv.url, HUB_TEST_ADMIN_TOKEN);
        is((await hApi.patch("/api/devices", { enabled: true })).status, 200);
        const invRes = await hApi.post<{ deviceId: string; agentInstructions: string }>("/api/devices/invitations", {
          name: "桌面副机", hubUrl: `http://${lanIp}:${hostSrv.port}`,
        });
        is(invRes.status, 201);
        const joinRes = await api.post<{ id: string }>("/api/devices/join", { input: invRes.data.agentInstructions });
        is(joinRes.status, 202);
        await waitUntil(async () => {
          if (!hostFx.hub.envManager.listEnvs().some((e) => e.id === invRes.data.deviceId && e.online)) return false;
          const d = await getDevs(api);
          return d.role === "joined" && d.currentDeviceId === invRes.data.deviceId && d.canSwitchRole === true && (await roleState(api, joinRes.data.id)).status === "ready";
        }, 12_000);
        await rt.stopClean();
      });
    } finally {
      await hostSrv.close();
      await hostFx.close();
      rmTree(hostFx.dir);
    }
  }, 40_000);

  it.concurrent("upgrades v2 state-version.json via --prepare-state-storage and refuses v4 downgrade", async () => {
    const runPrep = (dir: string, version: number) => {
      const f = j(dir, "hub/state-version.json");
      writeJson(f, { version, preparedAt: version * 500 });
      return {
        f,
        run: () => execFileAsync(process.execPath, [runtimeDist, "--prepare-state-storage"], {
          cwd: dir, env: buildRuntimeEnvironment(process.env, { dataDir: dir, webDir: sharedWebDir }), timeout: 20_000,
        }),
      };
    };
    const [d1, d2] = [mkDir("kulo-rt-v2-"), mkDir("kulo-rt-v4-")];
    try {
      const p1 = runPrep(d1, 2);
      await p1.run();
      eq([readJson<{ version: number }>(p1.f).version, ex(j(d1, "hub/runtime-token")), ex(j(d1, "workspace"))], [3, false, false]);
      const p2 = runPrep(d2, 4);
      await rej(p2.run(), /newer version 4/i);
      is(readJson<{ version: number }>(p2.f).version, 4);
    } finally {
      for (const d of [d1, d2]) rmTree(d);
    }
  }, 30_000);
});

