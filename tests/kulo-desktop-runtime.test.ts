import fs from "node:fs";
import fsp from "node:fs/promises";
import http, { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile, fork } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { WebSocketServer } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { savePeerConfig } from "@kulo/env";
import { startKuloHubServer } from "@kulo/hub";
import { HTML_ARTIFACT_BROWSER_CSP, HTML_DIAGRAM_BROWSER_CSP } from "@kulo/protocol";
import { startNodeService, type NodeService } from "../packages/desktop/src/child-service.js";
import {
  desktopContentSecurityPolicy, desktopWindowChrome, externalHttpUrl, localHttpOrigin,
  parseDevelopmentMode, shouldAuthorizeDesktopRequest,
} from "../packages/desktop/src/desktop-config.js";
import {
  configureDesktopDirectoryPickerHandlers, createDesktopDirectoryPicker, DESKTOP_PICK_DIRECTORY_CHANNEL,
} from "../packages/desktop/src/directory-picker.js";
import {
  createDesktopFileActions, isTrustedFileActionSender, type DesktopFileConnection,
} from "../packages/desktop/src/file-actions.js";
import {
  buildRuntimeEnvironment, loadDesktopRuntimeOptions, prepareDesktopRuntime,
  readDesktopRuntimePort, resolveDesktopRuntimePaths, saveDesktopRuntimePort,
} from "../packages/desktop/src/runtime-config.js";
import { createRuntimeShutdown } from "../packages/desktop/src/runtime.js";
import { configureDesktopUiFailureHandler, type DesktopUiFailureContents } from "../packages/desktop/src/ui-failure.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubApiClient, createHubFixture, type HubApiClient } from "./helpers/hub-harness.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { createDeferred, readJson, registerCleanup, useTempDir, waitFor, writeFile, writeJson, writeTree } from "./helpers/temp-env.js";

const execFileAsync = promisify(execFile);
const j = path.join;
const [ex, ln, ch, rm] = [fs.existsSync, fs.symlinkSync, fs.chmodSync, fs.rmSync];
const [O7, W7, O12] = ["http://127.0.0.1:7799", "ws://127.0.0.1:7799/ws/client", "http://127.0.0.1:12345"];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const settle = () => new Promise<void>((r) => setImmediate(r));
const mkDir = (prefix: string) => useTempDir(prefix, { realpath: false, autoCleanup: false });
const td = (prefix = "kulo-rt-", opts?: Parameters<typeof useTempDir>[1]) => useTempDir(prefix, opts);
const md = (p: string) => fs.mkdirSync(p, { recursive: true });
const rmTree = (p: string) => rm(p, { recursive: true, force: true });
const rf = (p: string) => fs.readFileSync(p, "utf8");
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const rej = (p: unknown, m: string | RegExp) => expect(p).rejects.toThrow(m);
const calls = (m: { mock: { calls: unknown[][] } }) => m.mock.calls.length;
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
    const req = createRequire(new URL("../packages/desktop/package.json", import.meta.url));
    return j(path.dirname(req.resolve("electron/package.json")), "dist/Electron.app/Contents/MacOS/Electron");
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
      "SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "KULO_STATE_DIR", "KULO_IDENTITY_DIR",
      "KULO_PEER_CONFIG", "KULO_AUTH_TOKEN", "KULO_HUB_HOST", "KULO_HUB_PORT", "KULO_ENV_TOKENS",
      "KULO_HINDSIGHT_ENABLED", "OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY",
      "HF_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "AWS_PROFILE",
      "AWS_SECRET_ACCESS_KEY", "RANDOM_SERVICE_API_KEY", "PI_CODING_AGENT_DIR", "NODE_OPTIONS",
      "NODE_PATH", "ELECTRON_RUN_AS_NODE", "NODE_CHANNEL_FD",
    ];
    const kept = {
      PATH: "/usr/bin:/bin", HOME: os.homedir(), HTTPS_PROXY: "http://127.0.0.1:7890",
      NODE_EXTRA_CA_CERTS: "/cert.pem", SSH_AUTH_SOCK: "/var/run/test/Listeners",
    };
    const src = { ...kept, ...Object.fromEntries(stripped.map((k) => [k, "inherited"])) };
    expect(buildEnv(src, { dataDir, webDir: "/App/web", viteUrl: "http://127.0.0.1:5174" })).toEqual({
      ...kept, KULO_DESKTOP_DATA_DIR: dataDir, KULO_DESKTOP_WEB_DIR: "/App/web",
      KULO_STATE_DIR: j(dataDir, "hub"), KULO_IDENTITY_DIR: j(dataDir, "hub/identity"),
      KULO_PEER_CONFIG: j(dataDir, "peer/connection.json"),
      KULO_HUB_HOST: "127.0.0.1", KULO_DESKTOP_VITE_URL: "http://127.0.0.1:5174",
    });
    expect(src.KULO_STATE_DIR).toBe("inherited");
    const paths = resP(td());
    const tok = prep(paths);
    expect(tok).toMatch(/^[a-f0-9]{64}$/);
    expect([
      prep(paths), prep(resP(td())) !== tok, perm(paths.tokenPath),
      ...[paths.dataDir, paths.stateDir, paths.identityDir, paths.workspaceDir].map(perm),
      fs.readdirSync(paths.dataDir).includes(".env"),
      fs.readdirSync(paths.stateDir).some((n) => n.startsWith(".runtime-token-")),
    ]).toEqual([tok, true, 0o600, 0o700, 0o700, 0o700, 0o700, false, false]);
    const scratch = td();
    const lnk = j(scratch, "linked");
    ln(dataDir, lnk, "dir");
    expect(() => prep(resP(lnk))).toThrow("开发版数据目录不可用");
    const symP = resP(j(scratch, "sym"));
    const outTok = j(scratch, "out-tok");
    writeFile(outTok, "a".repeat(64), 0o644);
    md(symP.stateDir);
    ln(outTok, symP.tokenPath);
    expect(() => prep(symP)).toThrow();
    expect(perm(outTok)).toBe(0o644);
    const badP = resP(j(scratch, "bad"));
    writeFile(badP.tokenPath, "invalid-sensitive-content");
    const caught = catchErr(() => prep(badP));
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("invalid-sensitive-content");
    const pPaths = resP(j(scratch, "ports"));
    md(pPaths.dataDir);
    expect(rPort(pPaths)).toBe(0);
    sPort(pPaths, 48765);
    expect([rPort(pPaths), perm(pPaths.portPath)]).toEqual([48765, 0o600]);
    expect(() => sPort(pPaths, 48766)).toThrow("端口");
    for (const v of ["0", "65536", "1.5", "invalid", "1\n2", "-1", ""]) {
      fs.writeFileSync(pPaths.portPath, v);
      expect(() => rPort(pPaths)).toThrow("端口");
    }
    fs.unlinkSync(pPaths.portPath);
    const outPort = j(scratch, "out-port");
    writeFile(outPort, "48765\n", 0o644);
    ln(outPort, pPaths.portPath);
    expect(() => rPort(pPaths)).toThrow();
    expect(perm(outPort)).toBe(0o644);
    for (const bad of ["relative", "/"]) expect(() => resP(bad)).toThrow();
    const optEnv = { KULO_DESKTOP_DATA_DIR: "/Users/ex/Kulo Dev", KULO_DESKTOP_WEB_DIR: "/Apps/web" };
    expect(loadOpt(optEnv)).toEqual({ dataDir: optEnv.KULO_DESKTOP_DATA_DIR, webDir: optEnv.KULO_DESKTOP_WEB_DIR });
    const rooted = buildEnv(
      { PATH: "/usr/bin", KULO_DESKTOP_APP_ROOT: "/inh", KULO_DESKTOP_SOURCE_ROOT: "/inh-s", KULO_AUTH_TOKEN: "t" },
      { dataDir, appRoot: j(dataDir, "app"), trustedRoot: j(dataDir, "trust"), webDir: j(dataDir, "web"), shellVersion: "0.1.0" },
    );
    expect([loadOpt(rooted), rooted.KULO_DESKTOP_SOURCE_ROOT]).toEqual([
      { dataDir, appRoot: j(dataDir, "app"), trustedRoot: j(dataDir, "trust"), webDir: j(dataDir, "web"), shellVersion: "0.1.0" },
      undefined,
    ]);
    expect(() => loadOpt({ ...rooted, KULO_DESKTOP_APP_ROOT: "rel" })).toThrow();
    expect(() => buildEnv(src, { dataDir, webDir: "/w", shellVersion: "bad ver" })).toThrow();
    for (const u of [
      "https://ex.com", "http://localhost:5174", "http://127.0.0.1:5174/x",
      "http://u:s@127.0.0.1:5174", "http://127.0.0.1:5174/?token=s",
    ]) expect(() => loadOpt({ ...optEnv, KULO_DESKTOP_VITE_URL: u })).toThrow();
    const err = new Error("listener-close-failed");
    const [server, hub] = [{ close: vi.fn().mockRejectedValue(err) }, { close: vi.fn().mockResolvedValue(undefined) }];
    const close = createRuntimeShutdown({ server, hub });
    const first = close();
    expect(close()).toBe(first);
    await expect(first).rejects.toMatchObject({ errors: [err] });
    expect(server.close.mock.invocationCallOrder[0]).toBeLessThan(hub.close.mock.invocationCallOrder[0]!);
    const h2 = { close: vi.fn().mockResolvedValue(undefined) };
    await createRuntimeShutdown({ hub: h2 })();
    expect(h2.close).toHaveBeenCalledOnce();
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
    await expect(s1.ready).resolves.toBe("ready");
    const closing = s1.close();
    expect(s1.close()).toBe(closing);
    await closing;
    expect([rf(mk), s1.child.exitCode]).toEqual(["saved", 0]);
    const s2 = startSvc('process.send({type:"error",message:"Port unavailable"})\nprocess.on("message",()=>process.exit(0))');
    await rej(s2.ready, "Port unavailable");
    await s2.close();
    const s3 = startSvc('process.on("message",()=>process.exit(0))');
    const canc = rej(s3.ready, "启动已取消");
    await s3.close();
    await canc;
    const s4 = startSvc('process.on("message",()=>{})', 80);
    await rej(s4.ready, "启动超时");
    await s4.close();
    expect(s4.child.exitCode !== null || s4.child.signalCode !== null).toBe(true);
    expect([desktopWindowChrome("darwin"), desktopWindowChrome("win32"), desktopWindowChrome("linux")])
      .toEqual([{ titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } }, {}, {}]);
    const csp = desktopContentSecurityPolicy('<script>alert(1)</script><script src="/assets/app.js"></script>', O7, false);
    const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src "));
    expect([
      csp.includes("'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI='"),
      scriptSrc?.includes("'unsafe-inline'"), csp.includes("'unsafe-eval'"),
      csp.includes("connect-src 'self' ws://127.0.0.1:7799"),
    ]).toEqual([true, false, false, true]);
    const [mf, cf] = [{ origin: O7 }, { origin: "null" }];
    const preview = `${O7}/api/uploads/att_pub_0123456789012345678901234567890123456789/preview`;
    const base = { webContentsId: 7, frame: mf as { origin: string } | null, url: `${O7}/api/settings`, resourceType: "xhr", method: "GET" };
    const auth = (patch: Record<string, unknown>) => shouldAuthorizeDesktopRequest({ ...base, ...patch }, O7, 7, mf);
    for (const ok of [
      {}, { url: W7 }, { frame: cf, resourceType: "subFrame", url: preview },
      { frame: null, resourceType: "webSocket", initiatorOrigin: O7, url: W7 },
    ]) expect(auth(ok)).toBe(true);
    for (const bad of [
      { webContentsId: 8 }, { webContentsId: undefined }, { url: "http://127.0.0.1:7788/api/settings" },
      { url: "https://ex.com/api/settings" }, { url: `${O7}/assets/app.js` }, { frame: cf },
      { frame: { origin: O7 } }, { frame: null }, { frame: cf, resourceType: "subFrame", url: `${preview}?redirect=x` },
      { frame: cf, resourceType: "subFrame", url: preview, method: "POST" },
      { frame: null, resourceType: "webSocket", initiatorOrigin: "null", url: W7 },
    ]) expect(auth(bad)).toBe(false);
    expect([shouldAuthorizeDesktopRequest(base, O7, 7, undefined), localHttpOrigin(O7)]).toEqual([false, O7]);
    for (const v of ["https://ex.com", "http://localhost:7799", `${O7}/p`, `${O7}/?token=x`, "http://u:p@127.0.0.1:7799", undefined]) {
      expect(localHttpOrigin(v)).toBeUndefined();
    }
    expect(externalHttpUrl("https://ex.com/?q=ok&token=sec&x=sec", "sec")).toBe("https://ex.com/?q=ok");
    for (const v of ["https://ex.com/sec", "file:///etc/passwd", "javascript:alert(1)", "kulo://a", "https://u:p@ex.com"]) {
      expect(externalHttpUrl(v, "sec")).toBeUndefined();
    }
    const [devRoot, ctrl] = [td("kulo desktop dev "), td("kulo desktop ctrl ", { mode: 0o700 })];
    writeTree(devRoot, { "package.json": '{"name":"kulo-monorepo"}', "packages/desktop/dist/runtime.js": "", "packages/desktop/scripts/dev-server.mjs": "" });
    const args = [`--kulo-dev-root=${devRoot}`, `--kulo-dev-control=${ctrl}`];
    expect([parseDevelopmentMode(args), parseDevelopmentMode([])]).toEqual([{ root: fs.realpathSync(devRoot), controlDir: fs.realpathSync(ctrl) }, undefined]);
    expect(() => parseDevelopmentMode([args[0]!])).toThrow();
    ch(ctrl, 0o755);
    expect(() => parseDevelopmentMode(args)).toThrow("私有目录");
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
      const svc = createDesktopFileActions({ dataDir: dir, connection: () => conn, fetch: req, openPath, openExternal, chooseSavePath });
      registerCleanup(() => svc.close());
      return {
        dir, bytes, meta, req, openPath, openExternal, chooseSavePath, svc,
        open: (a: unknown = id, m: unknown = "default") => svc.openFile(a, m),
        setConn: (c?: DesktopFileConnection) => (conn = c),
      };
    };
    const f = mkFiles();
    await f.open();
    expect(f.req.mock.calls.map(([u]) => String(u))).toEqual([`${O12}/api/uploads/${id}/meta`, `${O12}/api/uploads/${id}`]);
    for (const [, init] of f.req.mock.calls) expect([init?.headers, init?.redirect]).toEqual([{ Authorization: "Bearer priv-cred" }, "error"]);
    const p1 = f.openPath.mock.calls[0]![0];
    expect([path.basename(p1), perm(path.dirname(p1))]).toEqual(["季度计划.pptx", 0o700]);
    await fsp.writeFile(p1, "user edits");
    await f.open();
    expect([f.openPath.mock.calls[1]![0] !== p1, await fsp.readFile(p1, "utf8")]).toEqual([true, "user edits"]);

    const sf = mkFiles();
    await expect(sf.svc.saveFile(id)).resolves.toBe("canceled");
    const dst = j(sf.dir, "saved.pptx");
    sf.chooseSavePath.mockResolvedValue(dst);
    await expect(sf.svc.saveFile(id)).resolves.toBe("saved");
    expect(await fsp.readFile(dst)).toEqual(sf.bytes);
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
    expect([
      new URL(hUrl).hostname, new URL(hUrl).port !== "12345", hRes.headers.get("content-security-policy"),
      html.includes('sandbox="allow-scripts allow-forms"'), html.includes("<button "), html.includes("priv-cred"),
      (await fetch(new URL("/api/settings", hUrl))).status, (await fetch(hUrl, { method: "POST" })).status, badHost,
    ]).toEqual(["127.0.0.1", true, HTML_ARTIFACT_BROWSER_CSP, true, false, false, 404, 404, 404]);
    await hf.svc.close();
    await expect(fetch(hUrl)).rejects.toThrow();

    const df = mkFiles("架构图.html", "text/html");
    df.meta.presentation = "diagram";
    await df.open(id, "browser");
    const dRes = await fetch(df.openExternal.mock.calls[0]![0]);
    const dHtml = await dRes.text();
    expect([
      dRes.headers.get("content-security-policy"), dHtml.includes('sandbox="allow-scripts"'),
      dHtml.includes("allow-forms"), dHtml.includes("color-scheme:light dark"),
    ]).toEqual([HTML_DIAGRAM_BROWSER_CSP, true, false, true]);

    const ef = mkFiles("installer.command", "text/plain");
    for (const v of ["/etc/passwd", "../a.pptx", "https://ex/f", { id }]) await rej(ef.open(v), "文件标识");
    for (const [fx, mode, msg, before] of [
      [ef, "shell", "打开方式"], [ef, "default", "先下载"], [f, "browser", "先下载"],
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

    const mf = { origin: O12 };
    const wc = { mainFrame: mf, isDestroyed: () => false };
    const own = { webContents: wc, isDestroyed: () => false };
    const trusted = isTrustedFileActionSender;
    expect(trusted({ sender: wc, senderFrame: mf }, own, O12)).toBe(true);
    for (const [s, o] of [
      [{ sender: wc, senderFrame: { origin: O12 } }, O12], [{ sender: wc, senderFrame: { origin: "null" } }, O12],
      [{ sender: wc, senderFrame: null }, O12], [{ sender: {}, senderFrame: mf }, O12],
      [{ sender: wc, senderFrame: mf }, "https://other.ex"],
    ] as const) expect(trusted(s, own, o)).toBe(false);
  });

  it("handles directory picker paths, timeouts, dedupe, and IPC auth", async () => {
    const preload = rf(j(repoRoot, "packages/desktop/src/preload.cts"));
    expect(preload).toContain(`"${DESKTOP_PICK_DIRECTORY_CHANNEL}"`);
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
        chooseDirectory: async (d) => {
          seen.push(d);
          return ret;
        },
        ...extra,
      });
      return { seen, picker, pick: (a?: unknown) => picker.pickDirectory(a) };
    };
    const p = mkPick(nested, { homeDirectory: () => root });
    const dp = (defaultPath: unknown) => ({ defaultPath });
    for (const arg of [
      undefined, {}, ...[undefined, "   ", nested, "~", "~/projects/kulo", j(nested, "missing/c"), j(readme, "c"), "rel/dir"].map(dp),
    ]) await expect(p.pick(arg)).resolves.toBe(nested);
    const rN = path.resolve(nested);
    expect(p.seen).toEqual([undefined, undefined, undefined, undefined, rN, path.resolve(root), rN, rN, rN, undefined]);
    const winP = mkPick("C:\\Users\\demo\\Code\\App", {
      platform: "win32", homeDirectory: () => "C:\\Users\\demo",
      stat: async (t) => (t === "C:\\Users\\demo\\Code" ? { isDirectory: () => true } : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))),
    });
    expect([await winP.pick(dp("~\\Code\\missing")), winP.seen]).toEqual(["C:\\Users\\demo\\Code\\App", ["C:\\Users\\demo\\Code"]]);
    const hangP = mkPick(`${HOME}/Projects`, { resolveTimeoutMs: 25, stat: () => new Promise(() => {}) });
    expect([await hangP.pick(dp("/Volumes/Dead/repo")), hangP.seen]).toEqual([`${HOME}/Projects`, [undefined]]);
    let reply: string | undefined;
    const outP = mkPick(undefined, { chooseDirectory: async () => reply });
    for (const [val, exp] of [[undefined, null], ["", null], [`${HOME}/ Folder With Spaces `, `${HOME}/ Folder With Spaces `]] as const) {
      reply = val;
      await expect(outP.pick()).resolves.toBe(exp);
    }
    for (const bad of ["relative/path", `${HOME}/bad\0path`]) {
      reply = bad;
      await rej(outP.pick(), "目录路径无效");
    }
    const q: Array<(v: string | undefined) => void> = [];
    const choose = vi.fn(() => new Promise<string | undefined>((r) => q.push(r)));
    const sfP = mkPick(undefined, { chooseDirectory: choose });
    const p1 = sfP.pick();
    expect(sfP.pick(dp(undefined))).toBe(p1);
    for (const bad of [null, "s", 1, [], new Date(), { extra: true }, dp(42), dp("/bad\np"), dp(`/${"a".repeat(9000)}`)]) {
      await rej(sfP.pick(bad), /参数无效|路径无效/);
    }
    await waitFor(() => q.length > 0);
    q.shift()!(`${HOME}/Moco`);
    expect([await p1, calls(choose)]).toEqual([`${HOME}/Moco`, 1]);
    const p2 = sfP.pick();
    await waitFor(() => q.length > 0);
    q.shift()!(undefined);
    await expect(p2).resolves.toBeNull();
    const map = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
    const mf = { origin: O7 };
    const wc = { mainFrame: mf, isDestroyed: () => false };
    configureDesktopDirectoryPickerHandlers({
      ipc: { handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => map.set(ch, fn) } as never,
      picker: mkPick(`${HOME}/Moco`).picker,
      owner: () => ({ isDestroyed: () => false, webContents: wc }), rendererOrigin: () => O7,
    });
    const handler = map.get(DESKTOP_PICK_DIRECTORY_CHANNEL)!;
    expect(() => handler({ sender: wc, senderFrame: { origin: "https://evil.example" } })).toThrow("无法从此页面选择本机目录");
    expect(() => handler({ sender: wc, senderFrame: mf }, {}, "extra")).toThrow("目录选择参数无效");
    await expect(handler({ sender: wc, senderFrame: mf })).resolves.toBe(`${HOME}/Moco`);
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
    expect(st.failStartup).toHaveBeenCalledWith(expect.objectContaining({ message: "界面脚本错误后未能继续显示。" }));
    expect(st.recover).not.toHaveBeenCalled();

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
    expect(f.checks).toHaveLength(0);

    const c = mkH();
    c.emit();
    c.emit();
    expect(c.checks).toHaveLength(1);
    await c.done(0, false);
    c.emit();
    await c.done(1, "true");
    expect(c.recover).not.toHaveBeenCalled();
    c.emit();
    await c.done(2, true);
    c.emit();
    expect([c.checks.length, calls(c.recover)]).toEqual([3, 1]);

    const n = mkH();
    n.emit();
    n.nav(true, false);
    n.emit();
    await n.done(0, true);
    expect(n.recover).not.toHaveBeenCalled();
    n.nav(false, false);
    n.nav(true, true);
    await n.done(1, true);
    expect(n.recover).toHaveBeenCalledOnce();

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
      expect([calls(x.recover), calls(x.failStartup)]).toEqual([0, 0]);
    }
    const errF = mkH();
    errF.emit();
    await errF.done(0, "diag", true);
    expect(errF.checkFailed).toHaveBeenCalledExactlyOnceWith();
    errF.emit();
    errF.nav(true, false);
    await errF.done(1, "stale", true);
    expect(errF.checkFailed).toHaveBeenCalledOnce();

    const w = mkH();
    const details = { level: "error", frame: w.contents.mainFrame, sourceId: `${O7}/assets/app.js?secret=priv` };
    const throwUnread = () => {
      throw new Error("unread");
    };
    Object.defineProperty(details, "message", { get: throwUnread });
    Object.defineProperty(details, "stack", { get: throwUnread });
    w.native(details);
    const code = w.checks[0]!.scripts[0]!.code;
    expect([w.checks[0]!.world, code.length < 512, code.includes('document.getElementById("root")'), code.includes("priv")])
      .toEqual([999, true, true, false]);
    expect(code).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|fetch\(|\.message|\.stack/);
  });

  it.runIf(process.platform === "darwin" && Boolean(electronExe) && ex(electronExe))(
    "detects uncaught same-origin blank page in a real hidden Electron window",
    async () => {
      const root = td("kulo-ui-electron-");
      const uiSrc = rf(fileURLToPath(new URL("../packages/desktop/src/ui-failure.ts", import.meta.url)));
      const compiled = ts.transpileModule(uiSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } });
      const entry = j(root, "main.cjs");
      const script = `const { app, BrowserWindow } = require('electron')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { EventEmitter, once } = require('node:events')
const { configureDesktopUiFailureHandler } = require('./ui-failure.cjs')
const prof = path.join(__dirname, 'profile'), sess = path.join(prof, 'chromium')
fs.mkdirSync(sess, { recursive: true, mode: 0o700 })
app.setName('Kulo UI Failure Regression'); app.setPath('userData', prof); app.setPath('sessionData', sess)
let win, srv
const out = (v, code) => { console.log('KULO_UI_TEST:' + JSON.stringify(v)); app.exit(code) }
const wd = setTimeout(() => out({ ok: false }, 1), 15000)
const wipe = 'document.getElementById("root").replaceChildren()\\nthrow new Error('
const js = { '/nf.js': 'console.error("nf")', '/ch.js': 'throw new Error("ch")', '/f.js': wipe + '"f")', '/s.js': wipe + '"s")' }
const pg = (b) => '<html><body>' + b + '</body></html>'
const html = { '/ch.html': pg('<script src="/ch.js"></script>'), '/s.html': pg('<div id="root"><main>i</main></div><script src="/s.js"></script>'), '/': pg('<div id="root"><main>ready</main></div>') }
async function main() {
  srv = http.createServer((q, r) => {
    const p = new URL(q.url, 'http://127.0.0.1').pathname
    r.setHeader('Cache-Control', 'no-store'); r.setHeader('Content-Type', js[p] ? 'application/javascript' : 'text/html'); r.end(js[p] || html[p] || html['/'])
  })
  await new Promise((res, rj) => srv.once('error', rj).listen(0, '127.0.0.1', res))
  const origin = 'http://127.0.0.1:' + srv.address().port
  await app.whenReady(); app.dock?.hide()
  win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } })
  const c = win.webContents, ev = new EventEmitter(), worlds = [], reasons = []
  let booting = true, recovered = 0, startupFailed = 0, checks = 0, checkFailures = 0
  configureDesktopUiFailureHandler({
    contents: {
      get mainFrame() { return c.mainFrame }, isDestroyed: () => c.isDestroyed(), on: (n, l) => c.on(n, l),
      executeJavaScriptInIsolatedWorld(w, code) { checks += 1; worlds.push(w); return c.executeJavaScriptInIsolatedWorld(w, code).then((v) => (ev.emit('checked', v), v)) },
    },
    rendererOrigin: () => origin, isBooting: () => booting, isQuitting: () => false,
    failStartup(e) { startupFailed += 1; reasons.push(e.message); ev.emit('startup-failure') },
    async recover(m) { recovered += 1; reasons.push(m); ev.emit('recovered') },
    checkFailed() { checkFailures += 1 },
  })
  const onCon = (suf) => new Promise((res) => {
    const l = (d) => { if (!d.sourceId.endsWith(suf)) return; c.off('console-message', l); res({ mainFrame: d.frame === c.mainFrame, origin: d.frame.origin }) }
    c.on('console-message', l)
  })
  const inject = (tag, par, src) => c.executeJavaScript(\`Object.assign(document.\${par}.appendChild(document.createElement('\${tag}')),{src:\${JSON.stringify(src)}})\`)
  await c.loadURL(origin + '/'); booting = false
  const [[nfBlank], nfDet] = await Promise.all([once(ev, 'checked'), onCon('/nf.js'), inject('script', 'head', '/nf.js')])
  await new Promise(setImmediate); const preChild = checks
  const [chDet] = await Promise.all([onCon('/ch.js'), inject('iframe', 'body', '/ch.html')])
  await new Promise(setImmediate); const childChecks = checks - preChild
  const [, fDet] = await Promise.all([once(ev, 'recovered'), onCon('/f.js'), inject('script', 'head', '/f.js')])
  const rootAfterFatal = await c.executeJavaScript('document.getElementById("root").childElementCount')
  booting = true; await Promise.all([once(ev, 'startup-failure'), c.loadURL(origin + '/s.html')])
  return {
    ok: true, recovered, startupFailed, checks, checkFailures, nfBlank, childChecks, rootAfterFatal,
    worldsOk: worlds.every((w) => w === 999), reasonsOk: reasons.every((m) => m === '界面脚本错误后未能继续显示。'),
    sameOriginMainFrame: fDet.mainFrame && fDet.origin === origin && nfDet.mainFrame, childIgnored: !chDet.mainFrame,
    isolated: fs.realpathSync(app.getPath('userData')) === fs.realpathSync(prof) && fs.realpathSync(app.getPath('sessionData')) === fs.realpathSync(sess),
    hidden: !win.isVisible(),
  }
}
main().then(async (r) => { clearTimeout(wd); if (win && !win.isDestroyed()) win.destroy(); srv.closeAllConnections(); await new Promise((res) => srv.close(res)); out(r, 0) }, (e) => { clearTimeout(wd); out({ ok: false, error: e.message }, 1) })`;
      writeTree(root, { "main.cjs": script, "ui-failure.cjs": compiled.outputText });
      fs.mkdirSync(j(root, "home"));
      fs.mkdirSync(j(root, "tmp"));
      const res = await execFileAsync(electronExe, [entry], {
        cwd: root, timeout: 20_000, maxBuffer: 256 * 1024,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: j(root, "home"), TMPDIR: j(root, "tmp"), LANG: "en_US.UTF-8" },
      });
      const line = res.stdout.split("\n").find((v) => v.startsWith("KULO_UI_TEST:"));
      expect(line, res.stderr.slice(-4000)).toBeDefined();
      expect(JSON.parse(line!.slice("KULO_UI_TEST:".length))).toEqual({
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
  type DevicesResp = {
    role?: string; hubName?: string; currentDeviceId?: string; currentDeviceKnown?: boolean;
    canSwitchRole?: boolean; hubError?: string; devices?: Array<Record<string, unknown>>;
  };

  let [sharedDir, tsconfigPath, sharedWebDir] = ["", "", ""];
  const tsxImport = createRequire(import.meta.url).resolve("tsx");
  const runtimeTs = fileURLToPath(new URL("../packages/desktop/src/runtime.ts", import.meta.url));
  const runtimeDist = fileURLToPath(new URL("../packages/desktop/dist/runtime.js", import.meta.url));
  const lanIp = Object.values(os.networkInterfaces()).flat().find((e) => e && !e.internal && e.family === "IPv4")?.address;
  const getDevs = async (api: HubApiClient) => (await api.get<DevicesResp>("/api/devices")).data;
  const roleState = async (api: HubApiClient, id: string) =>
    (await api.get<Record<string, unknown>>(`/api/devices/role-transition?id=${id}`)).data;
  const sendJson = (r: http.ServerResponse, body: string, code = 200) =>
    r.writeHead(code, { "content-type": "application/json" }).end(body);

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

  function startRuntime(existingDataDir?: string, fault?: Fault) {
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
    const child = fork(runtimeTs, [], {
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
      expect(await exited).toEqual({ code: 0, signal: null });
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
      expect([
        origin.protocol, origin.hostname, Number(origin.port) > 0, r.token !== "inherited-management-token",
        rf(paths.tokenPath), perm(paths.tokenPath), perm(paths.identityDir),
        ex(j(paths.stateDir, "kulo.sqlite")), fs.readdirSync(rt.outsideDir),
      ]).toEqual(["http:", "127.0.0.1", true, true, r.token, 0o600, 0o700, true, []]);
      expect(r.token).toMatch(/^[a-f0-9]{64}$/);
      expect((await api.get("/", { token: null })).text).toContain("Kulo desktop test");
      expect((await api.get<{ blocks: { model: { value: { defaultModel: string } } } }>("/api/settings")).data.blocks.model.value.defaultModel).toBe("");
      expect((await api.get<{ directory: string }>("/api/identity/files")).data.directory).toBe(paths.identityDir);
      const devs = await getDevs(api);
      expect(devs).toMatchObject({ hubName: os.hostname(), currentDeviceId: "local", currentDeviceKnown: true });
      expect(devs.devices?.[0]).toMatchObject({ id: "local", name: os.hostname() });
      expect((await api.get("/api/envs/local/system-permissions")).status).not.toBe(409);
      if (action === "shutdown") rt.child.send({ type: "shutdown" });
      else rt.child.disconnect();
      expect([await rt.exited, rt.output().includes(r.token), rt.output().includes("inherited-model-key")])
        .toEqual([{ code: 0, signal: null }, false, false]);
      await expect(fetch(`${r.url}/api/health`)).rejects.toThrow();
    }), 30_000);

  it.concurrent("reuses loopback origin/token on restart and toggles LAN join installer", () =>
    withReady(async ({ rt: r1, r: ready1, api: api1, paths }) => {
      const port = Number(new URL(ready1.url).port);
      const lanUrl = lanIp ? `http://${lanIp}:${port}/connect/install.sh` : undefined;
      if (lanUrl) {
        await expect(fetch(lanUrl)).rejects.toThrow();
        expect((await api1.patch("/api/devices", { enabled: true })).status).toBe(200);
        await waitUntil(async () => {
          const res = await fetch(lanUrl).catch(() => undefined);
          return res?.status === 200 && (await res.text()).startsWith("#!/bin/sh");
        }, 5_000);
      }
      await r1.stopClean();
      await withReady(async ({ rt: r2, r: ready2, api: api2 }) => {
        expect([ready2.url, ready2.token, readDesktopRuntimePort(paths)]).toEqual([ready1.url, ready1.token, port]);
        if (lanUrl) {
          const res = await fetch(lanUrl);
          expect([res.status, (await res.text()).includes("/connect/peer.mjs")]).toEqual([200, true]);
          expect((await api2.patch("/api/devices", { enabled: false })).status).toBe(200);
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
    let target = "";
    let pairCalls = 0;
    let topics: http.ServerResponse | undefined;
    let rtDir = "";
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
          expect(res.status).toBe(202);
          return res.data.id;
        };
        const first = await join();
        await waitUntil(() => Boolean(topics), 8_000);
        expect([await roleState(api, first), ex(paths.peerConfigPath)]).toEqual([expect.objectContaining({ status: "switching" }), false]);
        topics!.writeHead(503).end();
        topics = undefined;
        await waitUntil(async () => {
          const s = await roleState(api, first);
          return s.status === "failed" && String(s.error).includes("已恢复本机独立运行");
        }, 8_000);
        expect(await getDevs(api)).toMatchObject({ role: "hub", currentDeviceId: "local" });
        const retry = await join();
        await waitUntil(() => Boolean(topics), 8_000);
        sendJson(topics!, '{"items":[]}');
        await waitUntil(async () => (await roleState(api, retry)).status === "ready", 8_000);
        expect([ex(paths.peerConfigPath), pairCalls]).toEqual([true, 1]);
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
        expect(rt.errors.join("\n")).toContain("EADDRINUSE");
        expect([await rt.exited, readDesktopRuntimePort(paths)]).toEqual([{ code: 1, signal: null }, port]);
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
      expect([msg.includes("intentional backend failure"), msg.includes(r.token), await rt.exited, rt.output().includes(r.token)])
        .toEqual([true, false, { code: 1, signal: null }, false]);
      await expect(fetch(`${r.url}/api/health`)).rejects.toThrow();
    }, undefined, fault), 30_000);

  it.concurrent("starts in Peer mode without local DB and hot-switches to Hub on leave", async () => {
    const peer = prepPeerDir("kulo-rt-peer-", {
      hubUrl: "http://127.0.0.1:9", deviceId: "dev-desktop-peer", name: "DesktopPeer",
      envToken: "peer-env-sec", clientToken: "peer-cli-sec",
    });
    try {
      await withReady(async ({ rt, api, paths }) => {
        expect(ex(j(paths.stateDir, "kulo.sqlite"))).toBe(false);
        expect((await api.get("/", { token: null })).text).toContain("Kulo desktop test");
        const peerDev = await getDevs(api);
        expect([peerDev, Boolean(peerDev.hubError)]).toEqual([expect.objectContaining({ role: "joined", canSwitchRole: true }), true]);
        const leaveRes = await api.post<{ id: string; targetRole: string; status: string }>("/api/devices/leave");
        expect(leaveRes).toMatchObject({ status: 202, data: { targetRole: "hub", status: "switching" } });
        await waitUntil(async () => {
          const d = await getDevs(api);
          return d.role === "hub" && d.currentDeviceId === "local" && (await roleState(api, leaveRes.data.id)).status === "ready";
        });
        expect([ex(paths.peerConfigPath), ex(j(paths.stateDir, "kulo.sqlite"))]).toEqual([false, true]);
        await rt.stopClean();
        expect([rt.output().includes("peer-env-sec"), rt.output().includes("peer-cli-sec")]).toEqual([false, false]);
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
        expect(remote.state.pings).toBe(0);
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
        expect((await hApi.patch("/api/devices", { enabled: true })).status).toBe(200);
        const invRes = await hApi.post<{ deviceId: string; agentInstructions: string }>("/api/devices/invitations", {
          name: "桌面副机", hubUrl: `http://${lanIp}:${hostSrv.port}`,
        });
        expect(invRes.status).toBe(201);
        const joinRes = await api.post<{ id: string }>("/api/devices/join", { input: invRes.data.agentInstructions });
        expect(joinRes.status).toBe(202);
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
      expect([readJson<{ version: number }>(p1.f).version, ex(j(d1, "hub/runtime-token")), ex(j(d1, "workspace"))]).toEqual([3, false, false]);
      const p2 = runPrep(d2, 4);
      await rej(p2.run(), /newer version 4/i);
      expect(readJson<{ version: number }>(p2.f).version).toBe(4);
    } finally {
      for (const d of [d1, d2]) rmTree(d);
    }
  }, 30_000);
});
