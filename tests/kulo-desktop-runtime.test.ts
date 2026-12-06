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
import { createHubApiClient } from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const execFileAsync = promisify(execFile);
const j = path.join;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const settle = () => new Promise<void>((r) => setImmediate(r));
const mkDir = (prefix: string) => fs.mkdtempSync(j(os.tmpdir(), prefix));
const td = (prefix = "kulo-rt-", opts?: Parameters<typeof useTempDir>[1]) => useTempDir(prefix, opts);
const rf = (p: string) => fs.readFileSync(p, "utf8");
const perm = (p: string) => fs.statSync(p).mode & 0o777;
const wf = (p: string, text: string, mode?: number) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, mode ? { mode } : undefined);
};
const waitUntil = (fn: () => unknown | Promise<unknown>, timeoutMs = 10_000) =>
  waitFor(fn, { timeoutMs, intervalMs: 20, retryOnError: true });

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
    const built = buildRuntimeEnvironment(src, { dataDir, webDir: "/App/web", viteUrl: "http://127.0.0.1:5174" });
    expect(built).toEqual({
      ...kept, KULO_DESKTOP_DATA_DIR: dataDir, KULO_DESKTOP_WEB_DIR: "/App/web",
      KULO_STATE_DIR: j(dataDir, "hub"), KULO_IDENTITY_DIR: j(dataDir, "hub", "identity"),
      KULO_PEER_CONFIG: j(dataDir, "peer", "connection.json"),
      KULO_HUB_HOST: "127.0.0.1", KULO_DESKTOP_VITE_URL: "http://127.0.0.1:5174",
    });
    expect(src.KULO_STATE_DIR).toBe("inherited");
    const paths = resolveDesktopRuntimePaths(td());
    const tok = prepareDesktopRuntime(paths);
    expect(tok).toMatch(/^[a-f0-9]{64}$/);
    expect(prepareDesktopRuntime(paths)).toBe(tok);
    expect(prepareDesktopRuntime(resolveDesktopRuntimePaths(td()))).not.toBe(tok);
    for (const d of [paths.dataDir, paths.stateDir, paths.identityDir, paths.workspaceDir]) {
      expect(perm(d)).toBe(0o700);
    }
    expect(perm(paths.tokenPath)).toBe(0o600);
    expect(fs.readdirSync(paths.dataDir)).not.toContain(".env");
    expect(fs.readdirSync(paths.stateDir).some((n) => n.startsWith(".runtime-token-"))).toBe(false);
    const scratch = td();
    const lnk = j(scratch, "linked");
    fs.symlinkSync(dataDir, lnk, "dir");
    expect(() => prepareDesktopRuntime(resolveDesktopRuntimePaths(lnk))).toThrow("开发版数据目录不可用");
    const symP = resolveDesktopRuntimePaths(j(scratch, "sym"));
    const outTok = j(scratch, "out-tok");
    wf(outTok, "a".repeat(64), 0o644);
    fs.mkdirSync(symP.stateDir, { recursive: true });
    fs.symlinkSync(outTok, symP.tokenPath);
    expect(() => prepareDesktopRuntime(symP)).toThrow();
    expect(perm(outTok)).toBe(0o644);
    const badP = resolveDesktopRuntimePaths(j(scratch, "bad"));
    wf(badP.tokenPath, "invalid-sensitive-content");
    let caught: unknown;
    try {
      prepareDesktopRuntime(badP);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("invalid-sensitive-content");
    const pPaths = resolveDesktopRuntimePaths(j(scratch, "ports"));
    fs.mkdirSync(pPaths.dataDir, { recursive: true });
    expect(readDesktopRuntimePort(pPaths)).toBe(0);
    saveDesktopRuntimePort(pPaths, 48765);
    expect([readDesktopRuntimePort(pPaths), perm(pPaths.portPath)]).toEqual([48765, 0o600]);
    expect(() => saveDesktopRuntimePort(pPaths, 48766)).toThrow("端口");
    for (const v of ["0", "65536", "1.5", "invalid", "1\n2", "-1", ""]) {
      fs.writeFileSync(pPaths.portPath, v);
      expect(() => readDesktopRuntimePort(pPaths)).toThrow("端口");
    }
    fs.unlinkSync(pPaths.portPath);
    const outPort = j(scratch, "out-port");
    wf(outPort, "48765\n", 0o644);
    fs.symlinkSync(outPort, pPaths.portPath);
    expect(() => readDesktopRuntimePort(pPaths)).toThrow();
    expect(perm(outPort)).toBe(0o644);
    expect(() => resolveDesktopRuntimePaths("relative")).toThrow();
    expect(() => resolveDesktopRuntimePaths("/")).toThrow();
    const optEnv = { KULO_DESKTOP_DATA_DIR: "/Users/ex/Kulo Dev", KULO_DESKTOP_WEB_DIR: "/Apps/web" };
    expect(loadDesktopRuntimeOptions(optEnv)).toEqual({ dataDir: optEnv.KULO_DESKTOP_DATA_DIR, webDir: optEnv.KULO_DESKTOP_WEB_DIR });
    const rooted = buildRuntimeEnvironment(
      { PATH: "/usr/bin", KULO_DESKTOP_APP_ROOT: "/inh", KULO_DESKTOP_SOURCE_ROOT: "/inh-s", KULO_AUTH_TOKEN: "t" },
      { dataDir, appRoot: j(dataDir, "app"), trustedRoot: j(dataDir, "trust"), webDir: j(dataDir, "web"), shellVersion: "0.1.0" },
    );
    expect(loadDesktopRuntimeOptions(rooted)).toEqual({
      dataDir, appRoot: j(dataDir, "app"), trustedRoot: j(dataDir, "trust"), webDir: j(dataDir, "web"), shellVersion: "0.1.0",
    });
    expect(rooted.KULO_DESKTOP_SOURCE_ROOT).toBeUndefined();
    expect(() => loadDesktopRuntimeOptions({ ...rooted, KULO_DESKTOP_APP_ROOT: "rel" })).toThrow();
    expect(() => buildRuntimeEnvironment(src, { dataDir, webDir: "/w", shellVersion: "bad ver" })).toThrow();
    for (const u of ["https://ex.com", "http://localhost:5174", "http://127.0.0.1:5174/x", "http://u:s@127.0.0.1:5174", "http://127.0.0.1:5174/?token=s"]) {
      expect(() => loadDesktopRuntimeOptions({ ...optEnv, KULO_DESKTOP_VITE_URL: u })).toThrow();
    }
    const err = new Error("listener-close-failed");
    const server = { close: vi.fn().mockRejectedValue(err) };
    const hub = { close: vi.fn().mockResolvedValue(undefined) };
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
    await expect(s2.ready).rejects.toThrow("Port unavailable");
    await s2.close();
    const s3 = startSvc('process.on("message",()=>process.exit(0))');
    const canc = expect(s3.ready).rejects.toThrow("启动已取消");
    await s3.close();
    await canc;
    const s4 = startSvc('process.on("message",()=>{})', 80);
    await expect(s4.ready).rejects.toThrow("启动超时");
    await s4.close();
    expect(s4.child.exitCode !== null || s4.child.signalCode !== null).toBe(true);
    expect(desktopWindowChrome("darwin")).toEqual({ titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } });
    expect([desktopWindowChrome("win32"), desktopWindowChrome("linux")]).toEqual([{}, {}]);
    const origin = "http://127.0.0.1:7799";
    const csp = desktopContentSecurityPolicy('<script>alert(1)</script><script src="/assets/app.js"></script>', origin, false);
    expect(csp).toContain("'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI='");
    expect(csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src "))).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("connect-src 'self' ws://127.0.0.1:7799");
    const [mf, cf] = [{ origin }, { origin: "null" }];
    const preview = `${origin}/api/uploads/att_pub_0123456789012345678901234567890123456789/preview`;
    const base = { webContentsId: 7, frame: mf as { origin: string } | null, url: `${origin}/api/settings`, resourceType: "xhr", method: "GET" };
    const auth = (patch: Record<string, unknown>) => shouldAuthorizeDesktopRequest({ ...base, ...patch }, origin, 7, mf);
    for (const ok of [
      {}, { url: "ws://127.0.0.1:7799/ws/client" }, { frame: cf, resourceType: "subFrame", url: preview },
      { frame: null, resourceType: "webSocket", initiatorOrigin: origin, url: "ws://127.0.0.1:7799/ws/client" },
    ]) expect(auth(ok)).toBe(true);
    for (const bad of [
      { webContentsId: 8 }, { webContentsId: undefined }, { url: "http://127.0.0.1:7788/api/settings" },
      { url: "https://ex.com/api/settings" }, { url: `${origin}/assets/app.js` }, { frame: cf },
      { frame: { origin } }, { frame: null }, { frame: cf, resourceType: "subFrame", url: `${preview}?redirect=x` },
      { frame: cf, resourceType: "subFrame", url: preview, method: "POST" },
      { frame: null, resourceType: "webSocket", initiatorOrigin: "null", url: "ws://127.0.0.1:7799/ws/client" },
    ]) expect(auth(bad)).toBe(false);
    expect(shouldAuthorizeDesktopRequest(base, origin, 7, undefined)).toBe(false);
    expect(localHttpOrigin(origin)).toBe(origin);
    for (const v of ["https://ex.com", "http://localhost:7799", `${origin}/p`, `${origin}/?token=x`, "http://u:p@127.0.0.1:7799", undefined]) {
      expect(localHttpOrigin(v)).toBeUndefined();
    }
    expect(externalHttpUrl("https://ex.com/?q=ok&token=sec&x=sec", "sec")).toBe("https://ex.com/?q=ok");
    for (const v of ["https://ex.com/sec", "file:///etc/passwd", "javascript:alert(1)", "kulo://a", "https://u:p@ex.com"]) {
      expect(externalHttpUrl(v, "sec")).toBeUndefined();
    }
    const devRoot = td("kulo desktop dev ");
    const ctrl = td("kulo desktop ctrl ", { mode: 0o700 });
    wf(j(devRoot, "package.json"), '{"name":"kulo-monorepo"}');
    wf(j(devRoot, "packages/desktop/dist/runtime.js"), "");
    wf(j(devRoot, "packages/desktop/scripts/dev-server.mjs"), "");
    const args = [`--kulo-dev-root=${devRoot}`, `--kulo-dev-control=${ctrl}`];
    expect(parseDevelopmentMode(args)).toEqual({ root: fs.realpathSync(devRoot), controlDir: fs.realpathSync(ctrl) });
    expect(parseDevelopmentMode([])).toBeUndefined();
    expect(() => parseDevelopmentMode([args[0]!])).toThrow();
    fs.chmodSync(ctrl, 0o755);
    expect(() => parseDevelopmentMode(args)).toThrow("私有目录");
  });
});

describe("desktop file actions, directory picker, and UI failure monitoring", () => {
  it("handles file open/save, symlink guards, HTML/diagram preview, and trusted senders", async () => {
    const id = "att_pub_0123456789012345678901234567890123456789";
    const mkFiles = (name = "季度计划.pptx", mimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation") => {
      const dir = td("kulo desktop files ");
      let conn: DesktopFileConnection | undefined = { url: "http://127.0.0.1:12345", token: "priv-cred" };
      const bytes = Buffer.from(name.endsWith(".html") ? '<h1>报告</h1><button id="run" onclick="this.textContent=2">1</button>' : "pptx bytes");
      const meta: Record<string, unknown> = { id, name, mimeType, size: bytes.length, kind: "file" };
      const req = vi.fn<typeof fetch>(async (u) => new URL(String(u)).pathname.endsWith("/meta")
        ? new Response(JSON.stringify({ attachment: meta }), { headers: { "content-type": "application/json" } })
        : new Response(bytes, { headers: { "content-length": String(bytes.length) } }));
      const openPath = vi.fn<(f: string) => Promise<string>>(async () => "");
      const openExternal = vi.fn<(u: string) => Promise<void>>(async () => {});
      const chooseSavePath = vi.fn<(n: string) => Promise<string | undefined>>(async () => undefined);
      const svc = createDesktopFileActions({ dataDir: dir, connection: () => conn, fetch: req, openPath, openExternal, chooseSavePath });
      registerCleanup(() => svc.close());
      return { dir, bytes, meta, req, openPath, openExternal, chooseSavePath, svc, setConn: (c?: DesktopFileConnection) => (conn = c) };
    };
    const f = mkFiles();
    await f.svc.openFile(id, "default");
    expect(f.req.mock.calls.map(([u]) => String(u)))
      .toEqual([`http://127.0.0.1:12345/api/uploads/${id}/meta`, `http://127.0.0.1:12345/api/uploads/${id}`]);
    for (const [, init] of f.req.mock.calls) {
      expect([init?.headers, init?.redirect]).toEqual([{ Authorization: "Bearer priv-cred" }, "error"]);
    }
    const p1 = f.openPath.mock.calls[0]![0];
    expect([path.basename(p1), perm(path.dirname(p1))]).toEqual(["季度计划.pptx", 0o700]);
    await fsp.writeFile(p1, "user edits");
    await f.svc.openFile(id, "default");
    expect(f.openPath.mock.calls[1]![0]).not.toBe(p1);
    expect(await fsp.readFile(p1, "utf8")).toBe("user edits");
    const sf = mkFiles();
    await expect(sf.svc.saveFile(id)).resolves.toBe("canceled");
    const dst = j(sf.dir, "saved.pptx");
    sf.chooseSavePath.mockResolvedValue(dst);
    await expect(sf.svc.saveFile(id)).resolves.toBe("saved");
    expect(await fsp.readFile(dst)).toEqual(sf.bytes);
    const [orig, lnk] = [j(sf.dir, "orig"), j(sf.dir, "lnk.pptx")];
    wf(orig, "keep");
    fs.symlinkSync(orig, lnk);
    sf.chooseSavePath.mockResolvedValue(lnk);
    await expect(sf.svc.saveFile(id)).rejects.toThrow("普通文件");
    fs.symlinkSync(sf.dir, j(sf.dir, "artifacts"));
    await expect(sf.svc.openFile(id, "default")).rejects.toThrow("缓存目录");
    const hf = mkFiles("交互报告.html", "text/html");
    await hf.svc.openFile(id, "browser");
    const hUrl = hf.openExternal.mock.calls[0]![0];
    expect([new URL(hUrl).hostname, new URL(hUrl).port !== "12345"]).toEqual(["127.0.0.1", true]);
    const hRes = await fetch(hUrl);
    expect(hRes.headers.get("content-security-policy")).toBe(HTML_ARTIFACT_BROWSER_CSP);
    const html = await hRes.text();
    expect(html).toContain('sandbox="allow-scripts allow-forms"');
    expect(html).not.toContain("<button ");
    expect(html).not.toContain("priv-cred");
    expect([(await fetch(new URL("/api/settings", hUrl))).status, (await fetch(hUrl, { method: "POST" })).status]).toEqual([404, 404]);
    const badHost = await new Promise<number | undefined>((res, rej) => {
      const r = httpRequest(hUrl, { headers: { Host: "evil.example" } }, (resp) => {
        resp.resume();
        res(resp.statusCode);
      });
      r.once("error", rej);
      r.end();
    });
    expect(badHost).toBe(404);
    await hf.svc.close();
    await expect(fetch(hUrl)).rejects.toThrow();
    const df = mkFiles("架构图.html", "text/html");
    df.meta.presentation = "diagram";
    await df.svc.openFile(id, "browser");
    const dRes = await fetch(df.openExternal.mock.calls[0]![0]);
    expect(dRes.headers.get("content-security-policy")).toBe(HTML_DIAGRAM_BROWSER_CSP);
    const dHtml = await dRes.text();
    expect(dHtml).toContain('sandbox="allow-scripts"');
    expect(dHtml).not.toContain("allow-forms");
    expect(dHtml).toContain("color-scheme:light dark");
    const ef = mkFiles("installer.command", "text/plain");
    for (const v of ["/etc/passwd", "../a.pptx", "https://ex/f", { id }]) {
      await expect(ef.svc.openFile(v, "default")).rejects.toThrow("文件标识");
    }
    await expect(ef.svc.openFile(id, "shell")).rejects.toThrow("打开方式");
    await expect(ef.svc.openFile(id, "default")).rejects.toThrow("先下载");
    await expect(f.svc.openFile(id, "browser")).rejects.toThrow("先下载");
    f.openPath.mockResolvedValueOnce("No app");
    await expect(f.svc.openFile(id, "default")).rejects.toThrow("默认应用");
    f.meta.size = (f.meta.size as number) + 1;
    await expect(f.svc.openFile(id, "default")).rejects.toThrow("文件已变化");
    f.meta.size = f.bytes.length;
    f.req.mockImplementationOnce(async () => {
      f.setConn({ url: "http://127.0.0.1:12346", token: "rep" });
      return new Response(JSON.stringify({ attachment: f.meta }));
    });
    await expect(f.svc.openFile(id, "default")).rejects.toThrow("后台连接已变化");
    f.meta.id = "att_pub_wrong";
    await expect(f.svc.openFile(id, "default")).rejects.toThrow("文件信息无效");
    f.meta.id = id;
    f.meta.size = 26 * 1024 * 1024;
    await expect(f.svc.openFile(id, "default")).rejects.toThrow("文件信息无效");
    f.setConn(undefined);
    await expect(f.svc.openFile(id, "default")).rejects.toThrow("后台尚未就绪");
    const origin = "http://127.0.0.1:12345";
    const mf = { origin };
    const wc = { mainFrame: mf, isDestroyed: () => false };
    const own = { webContents: wc, isDestroyed: () => false };
    expect(isTrustedFileActionSender({ sender: wc, senderFrame: mf }, own, origin)).toBe(true);
    for (const s of [
      { sender: wc, senderFrame: { origin } }, { sender: wc, senderFrame: { origin: "null" } },
      { sender: wc, senderFrame: null }, { sender: {}, senderFrame: mf },
    ]) expect(isTrustedFileActionSender(s, own, origin)).toBe(false);
    expect(isTrustedFileActionSender({ sender: wc, senderFrame: mf }, own, "https://other.ex")).toBe(false);
  });

  it("handles directory picker paths, timeouts, dedupe, and IPC auth", async () => {
    const preload = await fsp.readFile(j(repoRoot, "packages/desktop/src/preload.cts"), "utf8");
    expect(preload).toContain(`"${DESKTOP_PICK_DIRECTORY_CHANNEL}"`);
    expect(preload).toMatch(/import\s+type\s+\{[^}]*\}\s+from\s+"\.\/directory-picker\.js"/);
    expect(preload).not.toMatch(/import\s+(?!type\b)[^\n]*from\s+"\.\/directory-picker\.js"/);
    expect(preload).not.toMatch(/require\(["']\.\/directory-picker(?:\.js|\.cjs)?["']\)/);
    const root = td("kulo-dir-pick-");
    const nested = j(root, "projects", "kulo");
    const readme = j(nested, "README.md");
    wf(readme, "hi");
    const mkPick = (ret: string | undefined, extra: Partial<Parameters<typeof createDesktopDirectoryPicker>[0]> = {}) => {
      const seen: Array<string | undefined> = [];
      const picker = createDesktopDirectoryPicker({
        homeDirectory: () => "/Users/demo",
        chooseDirectory: async (d) => {
          seen.push(d);
          return ret;
        },
        ...extra,
      });
      return { seen, picker };
    };
    const p = mkPick(nested, { homeDirectory: () => root });
    for (const arg of [
      undefined, {}, { defaultPath: undefined }, { defaultPath: "   " }, { defaultPath: nested },
      { defaultPath: "~" }, { defaultPath: "~/projects/kulo" }, { defaultPath: j(nested, "missing", "c") },
      { defaultPath: j(readme, "c") }, { defaultPath: "rel/dir" },
    ]) await expect(p.picker.pickDirectory(arg)).resolves.toBe(nested);
    expect(p.seen).toEqual([
      undefined, undefined, undefined, undefined, path.resolve(nested), path.resolve(root),
      path.resolve(nested), path.resolve(nested), path.resolve(nested), undefined,
    ]);
    const winP = mkPick("C:\\Users\\demo\\Code\\App", {
      platform: "win32", homeDirectory: () => "C:\\Users\\demo",
      stat: async (t) => (t === "C:\\Users\\demo\\Code" ? { isDirectory: () => true } : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))),
    });
    await expect(winP.picker.pickDirectory({ defaultPath: "~\\Code\\missing" })).resolves.toBe("C:\\Users\\demo\\Code\\App");
    expect(winP.seen).toEqual(["C:\\Users\\demo\\Code"]);
    const hangP = mkPick("/Users/demo/Projects", { resolveTimeoutMs: 25, stat: () => new Promise(() => {}) });
    await expect(hangP.picker.pickDirectory({ defaultPath: "/Volumes/Dead/repo" })).resolves.toBe("/Users/demo/Projects");
    expect(hangP.seen).toEqual([undefined]);
    let reply: string | undefined;
    const outP = createDesktopDirectoryPicker({ homeDirectory: () => "/Users/demo", chooseDirectory: async () => reply });
    for (const [val, exp] of [[undefined, null], ["", null], ["/Users/demo/ Folder With Spaces ", "/Users/demo/ Folder With Spaces "]] as const) {
      reply = val;
      await expect(outP.pickDirectory()).resolves.toBe(exp);
    }
    for (const bad of ["relative/path", "/Users/demo/bad\0path"]) {
      reply = bad;
      await expect(outP.pickDirectory()).rejects.toThrow("目录路径无效");
    }
    const q: Array<(v: string | undefined) => void> = [];
    const choose = vi.fn(() => new Promise<string | undefined>((r) => q.push(r)));
    const sfP = createDesktopDirectoryPicker({ homeDirectory: () => "/Users/demo", chooseDirectory: choose });
    const p1 = sfP.pickDirectory();
    expect(sfP.pickDirectory({ defaultPath: undefined })).toBe(p1);
    for (const bad of [null, "s", 1, [], new Date(), { extra: true }, { defaultPath: 42 }, { defaultPath: "/bad\np" }, { defaultPath: `/${"a".repeat(9000)}` }]) {
      await expect(sfP.pickDirectory(bad)).rejects.toThrow(/参数无效|路径无效/);
    }
    await waitFor(() => q.length > 0);
    q.shift()!("/Users/demo/Moco");
    await expect(p1).resolves.toBe("/Users/demo/Moco");
    expect(choose).toHaveBeenCalledOnce();
    const p2 = sfP.pickDirectory();
    await waitFor(() => q.length > 0);
    q.shift()!(undefined);
    await expect(p2).resolves.toBeNull();
    const map = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
    const mf = { origin: "http://127.0.0.1:7799" };
    const wc = { mainFrame: mf, isDestroyed: () => false };
    configureDesktopDirectoryPickerHandlers({
      ipc: { handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => map.set(ch, fn) } as never,
      picker: mkPick("/Users/demo/Moco").picker,
      owner: () => ({ isDestroyed: () => false, webContents: wc }),
      rendererOrigin: () => "http://127.0.0.1:7799",
    });
    const handler = map.get(DESKTOP_PICK_DIRECTORY_CHANNEL)!;
    expect(() => handler({ sender: wc, senderFrame: { origin: "https://evil.example" } })).toThrow("无法从此页面选择本机目录");
    expect(() => handler({ sender: wc, senderFrame: mf }, {}, "extra")).toThrow("目录选择参数无效");
    await expect(handler({ sender: wc, senderFrame: mf })).resolves.toBe("/Users/demo/Moco");
  });

  it("monitors UI console failures in world 999 with nav, coalescing, and invalidation guards", async () => {
    type ConEvt = {
      level: string;
      sourceId: string;
      frame: { origin: string };
    };
    type NavEvt = {
      isMainFrame: boolean;
      isSameDocument: boolean;
    };
    type Check = {
      world: number;
      scripts: { code: string }[];
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    };
    const mkH = () => {
      const origin = "http://127.0.0.1:7799";
      const flags = { booting: false, quitting: false, destroyed: false, origin: origin as string | undefined };
      let onCon!: (d: ConEvt) => void;
      let onNav!: (d: NavEvt) => void;
      const checks: Check[] = [];
      const contents = {
        mainFrame: { origin }, isDestroyed: () => flags.destroyed,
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
        origin, flags, contents, checks, failStartup, recover, checkFailed,
        emit: (o: Record<string, unknown> = {}) => onCon({ level: "error", sourceId: `${origin}/assets/app.js`, frame: contents.mainFrame, ...o }),
        native: (d: ConEvt) => onCon(d),
        nav: (isMainFrame: boolean, isSameDocument: boolean) => onNav({ isMainFrame, isSameDocument }),
        done: async (i: number, v: unknown) => {
          checks[i]!.resolve(v);
          await settle();
        },
        fail: async (i: number, msg: string) => {
          checks[i]!.reject(new Error(msg));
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
    f.emit({ frame: { origin: f.origin } });
    for (const sourceId of ["https://ex/a.js", "http://127.0.0.1:7800/a.js", "http://localhost:7799/a.js", "file:///a.js", "", "/a.js", "http://u:p@127.0.0.1:7799/a.js"]) {
      f.emit({ sourceId });
    }
    for (const o of [undefined, "https://ex", "http://localhost:7799", "http://127.0.0.1:7799/p", "http://u:p@127.0.0.1:7799"]) {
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
    expect([c.checks.length, c.recover.mock.calls.length]).toEqual([3, 1]);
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
      (x: ReturnType<typeof mkH>) => (x.contents.mainFrame = { origin: x.origin }),
      (x: ReturnType<typeof mkH>) => (x.contents.mainFrame.origin = "http://127.0.0.1:7800"),
    ]) {
      const x = mkH();
      x.emit();
      inv(x);
      await x.done(0, true);
      expect([x.recover.mock.calls.length, x.failStartup.mock.calls.length]).toEqual([0, 0]);
    }
    const errF = mkH();
    errF.emit();
    await errF.fail(0, "diag");
    expect(errF.checkFailed).toHaveBeenCalledExactlyOnceWith();
    errF.emit();
    errF.nav(true, false);
    await errF.fail(1, "stale");
    expect(errF.checkFailed).toHaveBeenCalledOnce();
    const w = mkH();
    const details = { level: "error", frame: w.contents.mainFrame, sourceId: `${w.origin}/assets/app.js?secret=priv` };
    const throwUnread = () => {
      throw new Error("unread");
    };
    Object.defineProperty(details, "message", { get: throwUnread });
    Object.defineProperty(details, "stack", { get: throwUnread });
    w.native(details);
    const code = w.checks[0]!.scripts[0]!.code;
    expect(w.checks[0]!.world).toBe(999);
    expect(code.length).toBeLessThan(512);
    expect(code).toContain('document.getElementById("root")');
    expect(code).not.toContain("priv");
    expect(code).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|fetch\(|\.message|\.stack/);
  });

  it.runIf(process.platform === "darwin" && Boolean(electronExe) && fs.existsSync(electronExe))(
    "detects uncaught same-origin blank page in a real hidden Electron window",
    async () => {
      const root = td("kulo-ui-electron-");
      const uiSrc = await fsp.readFile(new URL("../packages/desktop/src/ui-failure.ts", import.meta.url), "utf8");
      const compiled = ts.transpileModule(uiSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } });
      const entry = j(root, "main.cjs");
      const script = [
        "const { app, BrowserWindow } = require('electron')",
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        "const http = require('node:http')",
        "const { EventEmitter, once } = require('node:events')",
        "const { configureDesktopUiFailureHandler } = require('./ui-failure.cjs')",
        "const prof = path.join(__dirname, 'profile')",
        "const sess = path.join(prof, 'chromium')",
        "fs.mkdirSync(sess, { recursive: true, mode: 0o700 })",
        "app.setName('Kulo UI Failure Regression')",
        "app.setPath('userData', prof)",
        "app.setPath('sessionData', sess)",
        "let win, srv",
        "const out = (v, code) => {",
        "  console.log('KULO_UI_TEST:' + JSON.stringify(v))",
        "  app.exit(code)",
        "}",
        "const wd = setTimeout(() => out({ ok: false }, 1), 15000)",
        "const wipe = 'document.getElementById(\"root\").replaceChildren()'",
        "const js = {",
        "  '/nf.js': 'console.error(\"nf\")',",
        "  '/ch.js': 'throw new Error(\"ch\")',",
        "  '/f.js': wipe + '\\nthrow new Error(\"f\")',",
        "  '/s.js': wipe + '\\nthrow new Error(\"s\")',",
        "}",
        "const html = {",
        "  '/ch.html': '<html><body><script src=\"/ch.js\"></script></body></html>',",
        "  '/s.html': '<html><body><div id=\"root\"><main>i</main></div><script src=\"/s.js\"></script></body></html>',",
        "  '/': '<html><body><div id=\"root\"><main>ready</main></div></body></html>',",
        "}",
        "async function main() {",
        "  srv = http.createServer((q, r) => {",
        "    const p = new URL(q.url, 'http://127.0.0.1').pathname",
        "    r.setHeader('Cache-Control', 'no-store')",
        "    r.setHeader('Content-Type', js[p] ? 'application/javascript' : 'text/html')",
        "    r.end(js[p] || html[p] || html['/'])",
        "  })",
        "  await new Promise((res, rej) => srv.once('error', rej).listen(0, '127.0.0.1', res))",
        "  const origin = 'http://127.0.0.1:' + srv.address().port",
        "  await app.whenReady()",
        "  app.dock?.hide()",
        "  win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } })",
        "  const c = win.webContents",
        "  const ev = new EventEmitter()",
        "  let booting = true, recovered = 0, startupFailed = 0, checks = 0, checkFailures = 0",
        "  const worlds = [], reasons = []",
        "  configureDesktopUiFailureHandler({",
        "    contents: {",
        "      get mainFrame() { return c.mainFrame },",
        "      isDestroyed: () => c.isDestroyed(),",
        "      on: (n, l) => c.on(n, l),",
        "      executeJavaScriptInIsolatedWorld(w, code) {",
        "        checks += 1",
        "        worlds.push(w)",
        "        return c.executeJavaScriptInIsolatedWorld(w, code).then((v) => (ev.emit('checked', v), v))",
        "      },",
        "    },",
        "    rendererOrigin: () => origin, isBooting: () => booting, isQuitting: () => false,",
        "    failStartup(e) {",
        "      startupFailed += 1",
        "      reasons.push(e.message)",
        "      ev.emit('startup-failure')",
        "    },",
        "    async recover(m) {",
        "      recovered += 1",
        "      reasons.push(m)",
        "      ev.emit('recovered')",
        "    },",
        "    checkFailed() { checkFailures += 1 },",
        "  })",
        "  const onCon = (suf) => new Promise((res) => {",
        "    const l = (d) => {",
        "      if (!d.sourceId.endsWith(suf)) return",
        "      c.off('console-message', l)",
        "      res({ mainFrame: d.frame === c.mainFrame, origin: d.frame.origin })",
        "    }",
        "    c.on('console-message', l)",
        "  })",
        "  const inject = (tag, parent, src) => c.executeJavaScript(`Object.assign(document.${parent}.appendChild(document.createElement('${tag}')),{src:${JSON.stringify(src)}})`)",
        "  await c.loadURL(origin + '/')",
        "  booting = false",
        "  const nf = Promise.all([once(ev, 'checked'), onCon('/nf.js'), inject('script', 'head', '/nf.js')])",
        "  const [[nfBlank], nfDet] = await nf",
        "  await new Promise(setImmediate)",
        "  const preChild = checks",
        "  const [chDet] = await Promise.all([onCon('/ch.js'), inject('iframe', 'body', '/ch.html')])",
        "  await new Promise(setImmediate)",
        "  const childChecks = checks - preChild",
        "  const [, fDet] = await Promise.all([once(ev, 'recovered'), onCon('/f.js'), inject('script', 'head', '/f.js')])",
        "  const rootAfterFatal = await c.executeJavaScript('document.getElementById(\"root\").childElementCount')",
        "  booting = true",
        "  await Promise.all([once(ev, 'startup-failure'), c.loadURL(origin + '/s.html')])",
        "  return {",
        "    ok: true, recovered, startupFailed, checks, checkFailures, nfBlank,",
        "    childChecks, rootAfterFatal,",
        "    worldsOk: worlds.every((w) => w === 999),",
        "    reasonsOk: reasons.every((m) => m === '界面脚本错误后未能继续显示。'),",
        "    sameOriginMainFrame: fDet.mainFrame && fDet.origin === origin && nfDet.mainFrame,",
        "    childIgnored: !chDet.mainFrame,",
        "    isolated: fs.realpathSync(app.getPath('userData')) === fs.realpathSync(prof) && fs.realpathSync(app.getPath('sessionData')) === fs.realpathSync(sess),",
        "    hidden: !win.isVisible(),",
        "  }",
        "}",
        "main().then(async (r) => {",
        "  clearTimeout(wd)",
        "  if (win && !win.isDestroyed()) win.destroy()",
        "  srv.closeAllConnections()",
        "  await new Promise((res) => srv.close(res))",
        "  out(r, 0)",
        "}, (e) => {",
        "  clearTimeout(wd)",
        "  out({ ok: false, error: e.message }, 1)",
        "})",
      ].join("\n");
      await Promise.all([
        fsp.writeFile(entry, script), fsp.writeFile(j(root, "ui-failure.cjs"), compiled.outputText),
        fsp.mkdir(j(root, "home")), fsp.mkdir(j(root, "tmp")),
      ]);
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
  type ExitInfo = {
    code: number | null;
    signal: NodeJS.Signals | null;
  };
  type ReadyMsg = {
    type: "ready";
    url: string;
    token: string;
  };
  type IpcMsg = {
    type?: unknown;
    url?: unknown;
    token?: unknown;
    message?: unknown;
  };
  type DevicesResp = {
    role?: string;
    hubName?: string;
    currentDeviceId?: string;
    currentDeviceKnown?: boolean;
    canSwitchRole?: boolean;
    hubError?: string;
    devices?: Array<Record<string, unknown>>;
  };
  type InviteResp = {
    deviceId: string;
    agentInstructions: string;
  };
  type LeaveResp = {
    id: string;
    targetRole: string;
    status: string;
  };
  type RegMsg = {
    type?: string;
    envId?: string;
  };

  let sharedDir = "";
  let tsconfigPath = "";
  let sharedWebDir = "";
  const tsxImport = createRequire(import.meta.url).resolve("tsx");
  const runtimeTs = fileURLToPath(new URL("../packages/desktop/src/runtime.ts", import.meta.url));
  const runtimeDist = fileURLToPath(new URL("../packages/desktop/dist/runtime.js", import.meta.url));
  const lanIp = Object.values(os.networkInterfaces()).flat().find((e) => e && !e.internal && e.family === "IPv4")?.address;

  beforeAll(() => {
    sharedDir = mkDir("kulo-rt-shared-");
    sharedWebDir = j(sharedDir, "web");
    wf(j(sharedWebDir, "index.html"), "<!doctype html><title>Kulo desktop test</title>");
    tsconfigPath = j(sharedDir, "runtime-tsconfig.json");
    wf(tsconfigPath, JSON.stringify({
      compilerOptions: {
        baseUrl: `${repoRoot}/`,
        paths: Object.fromEntries(["hub", "env", "protocol"].map((n) => [`@kulo/${n}`, [j(repoRoot, `packages/${n}/src/index.ts`)]])),
      },
    }));
  });
  afterAll(() => {
    if (sharedDir) fs.rmSync(sharedDir, { recursive: true, force: true });
  });

  async function startMockRemote(onReq: http.RequestListener, wsPath?: string) {
    const server = http.createServer(onReq);
    const wss = new WebSocketServer({ server, ...(wsPath ? { path: wsPath } : {}) });
    const state = { pings: 0, connected: false };
    wss.on("connection", (ws) => {
      ws.on("ping", () => {
        state.pings += 1;
      });
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString("utf8")) as RegMsg;
        if (m.type === "env.register") {
          state.connected = true;
          ws.send(JSON.stringify({ type: "hub.registered", envId: m.envId }));
        }
      });
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const close = async () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((res) => server.close(() => res()));
    };
    return { url, state, close };
  }

  function startRuntime(existingDataDir?: string, fault?: "uncaughtException" | "unhandledRejection") {
    const owned: string[] = [];
    const mk = (p: string) => {
      const d = mkDir(p);
      owned.push(d);
      return d;
    };
    const dataDir = existingDataDir ?? mk("kulo desktop runtime ");
    const [outsideDir, cwd] = [mk("kulo-rt-out-"), mk("kulo-rt-cwd-")];
    wf(j(cwd, ".env"), [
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
    const addOut = (c: Buffer) => {
      output += c.toString();
    };
    child.stdout?.on("data", addOut);
    child.stderr?.on("data", addOut);
    const exited = new Promise<ExitInfo>((res) => child.once("exit", (code, signal) => res({ code, signal })));
    const errors: string[] = [];
    const ready = new Promise<ReadyMsg>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Desktop runtime did not become ready.")), 25_000);
      const fail = (e: Error) => {
        clearTimeout(timer);
        reject(e);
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
          resolve(v as ReadyMsg);
        }
      });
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
      for (const d of owned) fs.rmSync(d, { recursive: true, force: true });
    };
    return { child, dataDir, outsideDir, ready, exited, errors, output: () => output, stopClean, cleanup };
  }

  it.concurrent.each(["shutdown", "disconnect"] as const)("starts isolated and exits on IPC %s", async (action) => {
    const rt = startRuntime();
    try {
      const r = await rt.ready;
      const origin = new URL(r.url);
      expect([origin.protocol, origin.hostname, Number(origin.port) > 0]).toEqual(["http:", "127.0.0.1", true]);
      expect(r.token).toMatch(/^[a-f0-9]{64}$/);
      expect(r.token).not.toBe("inherited-management-token");
      const paths = resolveDesktopRuntimePaths(rt.dataDir);
      expect([rf(paths.tokenPath), perm(paths.tokenPath), perm(paths.identityDir)]).toEqual([r.token, 0o600, 0o700]);
      expect([fs.existsSync(j(paths.stateDir, "kulo.sqlite")), fs.readdirSync(rt.outsideDir)]).toEqual([true, []]);
      const api = createHubApiClient(r.url, r.token);
      expect((await api.get("/", { token: null })).text).toContain("Kulo desktop test");
      expect((await api.get<{ blocks: { model: { value: { defaultModel: string } } } }>("/api/settings")).data.blocks.model.value.defaultModel).toBe("");
      expect((await api.get<{ directory: string }>("/api/identity/files")).data.directory).toBe(paths.identityDir);
      const devs = (await api.get<DevicesResp>("/api/devices")).data;
      expect(devs).toMatchObject({ hubName: os.hostname(), currentDeviceId: "local", currentDeviceKnown: true });
      expect(devs.devices?.[0]).toMatchObject({ id: "local", name: os.hostname() });
      expect((await api.get("/api/envs/local/system-permissions")).status).not.toBe(409);
      if (action === "shutdown") rt.child.send({ type: "shutdown" });
      else rt.child.disconnect();
      expect(await rt.exited).toEqual({ code: 0, signal: null });
      expect(rt.output()).not.toContain(r.token);
      expect(rt.output()).not.toContain("inherited-model-key");
      await expect(fetch(`${r.url}/api/health`)).rejects.toThrow();
    } finally {
      await rt.cleanup();
    }
  }, 30_000);

  it.concurrent("reuses loopback origin/token on restart and toggles LAN join installer", async () => {
    const r1 = startRuntime();
    let r2: ReturnType<typeof startRuntime> | undefined;
    try {
      const ready1 = await r1.ready;
      const port = Number(new URL(ready1.url).port);
      const api1 = createHubApiClient(ready1.url, ready1.token);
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
      r2 = startRuntime(r1.dataDir);
      const ready2 = await r2.ready;
      expect([ready2.url, ready2.token]).toEqual([ready1.url, ready1.token]);
      expect(readDesktopRuntimePort(resolveDesktopRuntimePaths(r1.dataDir))).toBe(port);
      if (lanUrl) {
        const res = await fetch(lanUrl);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("/connect/peer.mjs");
        const api2 = createHubApiClient(ready2.url, ready2.token);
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
    } finally {
      await r2?.cleanup();
      await r1.cleanup();
    }
  }, 35_000);

  it.concurrent("restores Hub after slow peer fails and retries consumed invite on same port", async () => {
    const rt = startRuntime();
    let target = "";
    let pairCalls = 0;
    let topics: http.ServerResponse | undefined;
    const remote = await startMockRemote((req, res) => {
      if (req.url === "/api/devices/pair") {
        res.writeHead(++pairCalls === 1 ? 200 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify(makePeerConfig({ name: "Temp", deviceId: "readiness-peer", hubUrl: target, clientToken: "c-tok", envToken: "e-tok", rootDir: rt.dataDir })));
      } else if (req.url === "/api/topics" && req.headers.authorization === "Bearer c-tok") topics = res;
      else res.writeHead(404).end();
    });
    target = remote.url;
    try {
      const r = await rt.ready;
      const api = createHubApiClient(r.url, r.token);
      const cfgPath = resolveDesktopRuntimePaths(rt.dataDir).peerConfigPath;
      const join = async () => {
        const res = await api.post<{ id: string }>("/api/devices/join", { input: target, token: "single-use-test-readiness-invite" });
        expect(res.status).toBe(202);
        return res.data.id;
      };
      const state = async (id: string) => (await api.get<Record<string, unknown>>(`/api/devices/role-transition?id=${id}`)).data;
      const first = await join();
      await waitUntil(() => Boolean(topics), 8_000);
      expect([await state(first), fs.existsSync(cfgPath)]).toEqual([expect.objectContaining({ status: "switching" }), false]);
      topics!.writeHead(503).end();
      topics = undefined;
      await waitUntil(async () => {
        const s = await state(first);
        return s.status === "failed" && String(s.error).includes("已恢复本机独立运行");
      }, 8_000);
      expect((await api.get("/api/devices")).data).toMatchObject({ role: "hub", currentDeviceId: "local" });
      const retry = await join();
      await waitUntil(() => Boolean(topics), 8_000);
      topics!.writeHead(200, { "content-type": "application/json" }).end('{"items":[]}');
      await waitUntil(async () => (await state(retry)).status === "ready", 8_000);
      expect([fs.existsSync(cfgPath), pairCalls]).toEqual([true, 1]);
      await rt.stopClean();
    } finally {
      await rt.cleanup();
      await remote.close();
    }
  }, 40_000);

  it.concurrent("fails on occupied saved port and preserves saved port", async () => {
    const dataDir = mkDir("kulo-rt-occ-");
    const srv = createServer();
    await new Promise<void>((res, rej) => {
      srv.once("error", rej);
      srv.listen(0, "127.0.0.1", res);
    });
    const port = (srv.address() as { port: number }).port;
    const paths = resolveDesktopRuntimePaths(dataDir);
    saveDesktopRuntimePort(paths, port);
    const rt = startRuntime(dataDir);
    try {
      await expect(rt.ready).rejects.toThrow("startup error");
      expect(rt.errors.join("\n")).toContain("EADDRINUSE");
      expect(await rt.exited).toEqual({ code: 1, signal: null });
      expect(readDesktopRuntimePort(paths)).toBe(port);
    } finally {
      await rt.cleanup();
      fs.rmSync(dataDir, { recursive: true, force: true });
      await new Promise<void>((res) => srv.close(() => res()));
    }
  }, 30_000);

  it.concurrent.each(["uncaughtException", "unhandledRejection"] as const)("cleans up after %s without token leak", async (fault) => {
    const rt = startRuntime(undefined, fault);
    try {
      const r = await rt.ready;
      const reported = new Promise<string>((res) => rt.child.on("message", (m: unknown) => {
        if (m && typeof m === "object" && (m as IpcMsg).type === "error") res(String((m as IpcMsg).message));
      }));
      rt.child.send({ type: "test-runtime-failure", token: r.token });
      const msg = await reported;
      expect(msg).toContain("intentional backend failure");
      expect(msg).not.toContain(r.token);
      expect(await rt.exited).toEqual({ code: 1, signal: null });
      expect(rt.output()).not.toContain(r.token);
      await expect(fetch(`${r.url}/api/health`)).rejects.toThrow();
    } finally {
      await rt.cleanup();
    }
  }, 30_000);

  it.concurrent("starts in Peer mode without local DB and hot-switches to Hub on leave", async () => {
    const dataDir = mkDir("kulo-rt-peer-");
    const paths = resolveDesktopRuntimePaths(dataDir);
    prepareDesktopRuntime(paths);
    savePeerConfig(makePeerConfig({
      hubUrl: "http://127.0.0.1:9", deviceId: "dev-desktop-peer", name: "DesktopPeer",
      envToken: "peer-env-sec", clientToken: "peer-cli-sec", rootDir: paths.workspaceDir,
    }), paths.peerConfigPath);
    const rt = startRuntime(dataDir);
    try {
      const r = await rt.ready;
      const api = createHubApiClient(r.url, r.token);
      expect(fs.existsSync(j(paths.stateDir, "kulo.sqlite"))).toBe(false);
      expect((await api.get("/", { token: null })).text).toContain("Kulo desktop test");
      const peerDev = (await api.get<DevicesResp>("/api/devices")).data;
      expect(peerDev).toMatchObject({ role: "joined", canSwitchRole: true });
      expect(peerDev.hubError).toBeTruthy();
      const leaveRes = await api.post<LeaveResp>("/api/devices/leave");
      expect(leaveRes).toMatchObject({ status: 202, data: { targetRole: "hub", status: "switching" } });
      await waitUntil(async () => {
        const d = (await api.get<DevicesResp>("/api/devices")).data;
        const t = (await api.get<{ status?: string }>(`/api/devices/role-transition?id=${leaveRes.data.id}`)).data;
        return d.role === "hub" && d.currentDeviceId === "local" && t.status === "ready";
      });
      expect([fs.existsSync(paths.peerConfigPath), fs.existsSync(j(paths.stateDir, "kulo.sqlite"))]).toEqual([false, true]);
      await rt.stopClean();
      expect(rt.output()).not.toContain("peer-env-sec");
      expect(rt.output()).not.toContain("peer-cli-sec");
    } finally {
      await rt.cleanup();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it.concurrent("joins a live remote Host and probes Peer WebSocket on system-resume IPC", async () => {
    const remote = await startMockRemote((_q, r) => {
      r.writeHead(200, { "content-type": "application/json" });
      r.end('{"items":[]}');
    }, "/ws/env");
    const pDir = mkDir("kulo-rt-res-");
    const pPaths = resolveDesktopRuntimePaths(pDir);
    prepareDesktopRuntime(pPaths);
    savePeerConfig(makePeerConfig({ hubUrl: remote.url, deviceId: "dev-resume", rootDir: pPaths.workspaceDir }), pPaths.peerConfigPath);
    const pRt = startRuntime(pDir);
    try {
      await pRt.ready;
      await waitUntil(() => remote.state.connected);
      expect(remote.state.pings).toBe(0);
      pRt.child.send({ type: "system-resume" });
      await waitUntil(() => remote.state.pings >= 1, 5_000);
      await pRt.stopClean();
    } finally {
      await pRt.cleanup();
      fs.rmSync(pDir, { recursive: true, force: true });
      await remote.close();
    }
    if (!lanIp) return;
    const hostDir = mkDir("kulo-rt-host-");
    const hostHub = await openTestHub({
      config: { stateDir: hostDir, host: "0.0.0.0", authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false, memory: { enabled: false } },
    });
    const hostSrv = await startKuloHubServer(hostHub, { host: "0.0.0.0", port: 0 });
    const rt = startRuntime();
    try {
      const hApi = createHubApiClient(hostSrv.url, HUB_TEST_ADMIN_TOKEN);
      expect((await hApi.patch("/api/devices", { enabled: true })).status).toBe(200);
      const invRes = await hApi.post<InviteResp>("/api/devices/invitations", {
        name: "桌面副机", hubUrl: `http://${lanIp}:${hostSrv.port}`,
      });
      expect(invRes.status).toBe(201);
      const r = await rt.ready;
      const rApi = createHubApiClient(r.url, r.token);
      const joinRes = await rApi.post<{ id: string }>("/api/devices/join", { input: invRes.data.agentInstructions });
      expect(joinRes.status).toBe(202);
      await waitUntil(async () => {
        if (!hostHub.envManager.listEnvs().some((e) => e.id === invRes.data.deviceId && e.online)) return false;
        const d = (await rApi.get<DevicesResp>("/api/devices")).data;
        const s = (await rApi.get<{ status?: string }>(`/api/devices/role-transition?id=${joinRes.data.id}`)).data;
        return d.role === "joined" && d.currentDeviceId === invRes.data.deviceId && d.canSwitchRole === true && s.status === "ready";
      }, 12_000);
      await rt.stopClean();
    } finally {
      await rt.cleanup();
      await hostSrv.close();
      await hostHub.close();
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  }, 40_000);

  it.concurrent("upgrades v2 state-version.json via --prepare-state-storage and refuses v4 downgrade", async () => {
    const runPrep = async (dir: string, version: number) => {
      const f = j(dir, "hub", "state-version.json");
      wf(f, JSON.stringify({ version, preparedAt: version * 500 }));
      return {
        f,
        run: () => execFileAsync(process.execPath, [runtimeDist, "--prepare-state-storage"], {
          cwd: dir, env: buildRuntimeEnvironment(process.env, { dataDir: dir, webDir: sharedWebDir }), timeout: 20_000,
        }),
      };
    };
    const [d1, d2] = [mkDir("kulo-rt-v2-"), mkDir("kulo-rt-v4-")];
    try {
      const p1 = await runPrep(d1, 2);
      await p1.run();
      expect(JSON.parse(rf(p1.f)).version).toBe(3);
      expect([fs.existsSync(j(d1, "hub", "runtime-token")), fs.existsSync(j(d1, "workspace"))]).toEqual([false, false]);
      const p2 = await runPrep(d2, 4);
      await expect(p2.run()).rejects.toThrow(/newer version 4/i);
      expect(JSON.parse(rf(p2.f)).version).toBe(4);
    } finally {
      fs.rmSync(d1, { recursive: true, force: true });
      fs.rmSync(d2, { recursive: true, force: true });
    }
  }, 30_000);
});
