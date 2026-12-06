import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";
import { runAgentCli, type AgentCliRunner } from "./agent-cli.js";
import {
  allSettledOk, asRecord, buildAgentCliEnv, check, decodeBase64Chunk, defined, hex, isSafePort,
  parseHttpsUrl, readNoFollowText, rmTree, runCancellable, sha256Hex, singleFlight, tmpRoot, withNoFollowFd,
} from "./computer-browser-host.js";
import { ensurePrivateDir } from "./platform-fs.js";

export interface MainChromeFlowTab { id: number; url: string }
export interface MainChromeFlowConnection { status: "ready" | "needs_connection" | "needs_review"; tabs: MainChromeFlowTab[]; message?: string }
export interface MainChromeAgentBrowserConnection { request(command: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<unknown>; close(): Promise<void> }
export interface MainChromeFlowSessionOptions { rootDir: string; runner?: AgentCliRunner; connectionFactory?: (rootDir: string, signal?: AbortSignal) => Promise<MainChromeAgentBrowserConnection> }
export interface FlowMediaDownloadOptions { expectedMediaUrl: string; allowedHosts: readonly string[]; signal?: AbortSignal; fetch?: typeof globalThis.fetch }
export type FlowMediaDownloadResult = { status: "completed"; file: { name: string; mimeType: "video/mp4"; size: number; sha256?: string } } | { status: "pending"; message: string };

const MAX_RESULT = 2 * 1024 * 1024, MAX_MEDIA = 250 * 1024 * 1024, MEDIA_CHUNK = 512 * 1024;
export const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PROJECT_PATH = new RegExp(`^((?:/fx/(?:[a-z]{2}(?:-[a-z]{2})?/)?tools/flow)?/project/${UUID_PATTERN})(?:/edit/${UUID_PATTERN})?/?$`, "i");
const TARGET_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function flowUrl(value: unknown): string | null {
  const u = parseHttpsUrl(value);
  if (!u) return null;
  const ok = u.hostname === "flow.google.com"
    || (u.hostname === "labs.google" && /^\/fx\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?tools\/flow(?:\/|$)/i.test(u.pathname));
  return ok ? u.origin + u.pathname : null;
}

export function flowProject(value: string): { url: string; root: string } | null {
  const c = flowUrl(value);
  if (!c) return null;
  const u = new URL(c), m = PROJECT_PATH.exec(u.pathname);
  return m ? { url: c, root: u.origin + m[1] } : null;
}

function envelope(value: unknown): Record<string, unknown> {
  const r = asRecord(value); check(r, "Invalid agent-browser receipt");
  const d = r.success === true ? asRecord(r.data) : undefined;
  check(d, "agent-browser operation not confirmed");
  return d;
}

class FlowTabSelectionError extends Error { constructor(readonly status: "needs_connection" | "needs_review", msg: string) { super(msg); } }
class FlowMediaStorageError extends Error {}
const pendingMedia = (): FlowMediaDownloadResult => ({ status: "pending", message: "视频下载未完成；未重新生成。" });
const mediaStorage = <T>(op: () => T): T => { try { return op(); } catch { throw new FlowMediaStorageError("Flow output storage is unavailable"); } };

function finalizeMedia(tmp: string, dest: string): FlowMediaDownloadResult {
  return mediaStorage(() => {
    const res = withNoFollowFd(tmp, fs.constants.O_RDONLY, (fd) => {
      const info = fs.fstatSync(fd), hdr = Buffer.alloc(12);
      if (!info.isFile() || info.size < 12 || info.size > MAX_MEDIA) return null;
      fs.readSync(fd, hdr, 0, 12, 0);
      if (hdr.toString("ascii", 4, 8) !== "ftyp") return null;
      const hash = createHash("sha256"), buf = Buffer.alloc(64 * 1024);
      for (let off = 0; off < info.size;) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, info.size - off), off);
        if (!n) return null;
        hash.update(buf.subarray(0, n)); off += n;
      }
      return fs.fstatSync(fd).size === info.size ? { size: info.size, sha256: hash.digest("hex") } : null;
    });
    if (!res) return pendingMedia();
    fs.renameSync(tmp, dest);
    return { status: "completed", file: { name: path.basename(dest), mimeType: "video/mp4", ...res } };
  });
}

async function writeFlowMediaFile(
  dest: string, write: (openTmp: () => number) => Promise<boolean>, onFinally?: () => Promise<void>,
): Promise<FlowMediaDownloadResult> {
  const tmp = `${dest}.download-${hex(12)}`;
  let fd: number | undefined;
  const openTmp = () => (fd = mediaStorage(() =>
    fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)));
  try {
    mediaStorage(() => { const p = fs.lstatSync(path.dirname(dest)); check(p.isDirectory() && !p.isSymbolicLink(), "Invalid storage"); });
    if (!(await write(openTmp))) return pendingMedia();
    if (fd !== undefined) { mediaStorage(() => fs.closeSync(fd!)); fd = undefined; }
    return finalizeMedia(tmp, dest);
  } catch (e) { if (e instanceof FlowMediaStorageError) throw e; return pendingMedia(); }
  finally {
    if (onFinally) await onFinally();
    mediaStorage(() => { if (fd !== undefined) fs.closeSync(fd); fs.rmSync(tmp, { force: true }); });
  }
}

/** Pinned to agent-browser 0.43.0 newline-JSON daemon protocol (one socket per request, no respawn). */
export async function openMainChromeAgentBrowser(
  rootDir: string, signal?: AbortSignal, runner: AgentCliRunner = runAgentCli,
): Promise<MainChromeAgentBrowserConnection> {
  const sockDir = fs.mkdtempSync(path.join(tmpRoot(), "kulo-flow-"));
  fs.chmodSync(sockDir, 0o700);
  const session = "f" + hex(6), config = path.join(sockDir, "config.json");
  fs.writeFileSync(config, JSON.stringify({ json: true, idleTimeout: "5m", pinTab: false }), { mode: 0o600 });
  const sidecar = (ext: string) => readNoFollowText(path.join(sockDir, session + ext), 128, "Invalid daemon identity").trim();
  const fail = (m: string) => new Error("Main Chrome " + m);

  let pid: number | undefined, ended = false, closing: Promise<void> | undefined;
  const identity = (): boolean => {
    try {
      const cur = Number(sidecar(".pid"));
      if (!Number.isSafeInteger(cur) || cur < 1 || (pid !== undefined && cur !== pid) || sidecar(".version") !== "0.43.0") return false;
      process.kill(cur, 0); pid ??= cur; return true;
    } catch { return false; }
  };

  const request = (cmd: Record<string, unknown>, reqSig?: AbortSignal, timeoutMs = 45_000): Promise<unknown> => {
    if (ended || !identity() || reqSig?.aborted) return Promise.reject(fail("connection was lost"));
    const encoded = JSON.stringify({ ...cmd, id: hex(16) }) + "\n";
    if (Buffer.byteLength(encoded) > MAX_RESULT) return Promise.reject(fail("input exceeds limit"));
    let sock: net.Socket;
    try {
      if (process.platform === "win32") { const port = Number(sidecar(".port")); check(isSafePort(port), "port"); sock = net.createConnection({ host: "127.0.0.1", port }); }
      else { const f = path.join(sockDir, session + ".sock"); check(fs.lstatSync(f).isSocket(), "sock"); sock = net.createConnection(f); }
    } catch { return Promise.reject(fail("socket unavailable")); }
    return runCancellable(timeoutMs, reqSig, (finish) => {
      const chunks: Buffer[] = []; let size = 0;
      sock.once("connect", () => (identity() ? sock.write(encoded) : finish(fail("daemon changed"))));
      sock.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > MAX_RESULT) return finish(fail("output exceeds limit"));
        chunks.push(chunk);
        const all = Buffer.concat(chunks), nl = all.indexOf(10);
        if (nl < 0) return;
        try {
          check(!all.subarray(nl + 1).toString("utf8").trim() && (cmd.action === "close" || identity()), "bad");
          finish(undefined, envelope(JSON.parse(all.subarray(0, nl).toString("utf8"))));
        } catch { finish(fail("operation not confirmed")); }
      });
      sock.once("error", () => finish(fail("connection was lost")));
      sock.once("close", () => finish(fail("receipt lost")));
      return { onAbort: () => finish(fail("cancelled")), onTimeout: () => finish(fail("operation not confirmed")), cleanup: () => sock.destroy() };
    });
  };

  const close = () => singleFlight(() => closing, (p) => { closing = p; }, async () => {
    if (ended) return;
    const dispose = () => { ended = true; rmTree(sockDir); };
    const alive = () => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } };
    if (!identity()) { if (!alive() && !fs.existsSync(path.join(sockDir, session + ".pid"))) return dispose(); throw fail("daemon identity changed"); }
    try { check((await request({ action: "close" }, undefined, 5000) as { closed?: unknown }).closed === true, "unconfirmed"); dispose(); }
    catch { if (!alive()) return dispose(); throw fail("connection could not detach"); }
  });

  try {
    const env = buildAgentCliEnv({ AGENT_BROWSER_SOCKET_DIR: sockDir, AGENT_BROWSER_NO_VERSION_CHECK: "1" });
    const cli = async (args: string[], timeoutMs: number) => envelope(await runner({
      tool: "agent-browser", args: ["--json", "--session", session, "--config", config, ...args], cwd: rootDir, env, signal, timeoutMs,
    }));
    const init = await cli(["--auto-connect", "tab", "list"], 35_000);
    check(identity() && !signal?.aborted && Array.isArray(init.tabs) && init.tabs.length <= 100, "Invalid tabs");
    const projects = init.tabs.filter((v): v is { targetId: string; url: string } => {
      const t = asRecord(v); return typeof t?.url === "string" && Boolean(flowProject(t.url)) && typeof t.targetId === "string" && TARGET_ID_RE.test(t.targetId);
    });
    if (projects.length !== 1) {
      throw new FlowTabSelectionError(
        projects.length ? "needs_review" : "needs_connection",
        projects.length ? "请保留唯一 Flow 项目后重新连接。" : "请在主 Chrome 打开 Flow 项目后重新连接。",
      );
    }
    const sel = projects[0]!, pin = await cli(["--pin-tab", "tab", sel.targetId], 15_000);
    check(identity() && !signal?.aborted && pin.targetId === sel.targetId && flowUrl(pin.url) === flowUrl(sel.url) && !pin.revived && !pin.dialogBlocked, "Target changed");
    return { request, close };
  } catch (e) { await close().catch(() => {}); throw e; }
}

const BLOB_PREP = `async (i) => {
  const u = new URL(i.source);
  if (u.protocol !== 'blob:' || u.origin !== location.origin) return { ready: false };
  const r = await fetch(u.href, { credentials: 'omit', redirect: 'error', cache: 'no-store' });
  const mime = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!r.ok || !r.body || !['', 'video/mp4', 'application/octet-stream'].includes(mime) || Number(r.headers.get('content-length')) > i.limit) {
    await r.body?.cancel(); return { ready: false };
  }
  const rd = r.body.getReader(), parts = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      if ((size += value.byteLength) > i.limit) { await rd.cancel(); return { ready: false }; }
      parts.push(value);
    }
  } finally { rd.releaseLock(); }
  if (size < 12) return { ready: false };
  globalThis[i.slot] = { nonce: i.nonce, source: i.source, blob: new Blob(parts, { type: mime }) };
  return { ready: true, size };
}`;
const BLOB_CHUNK = `async (i) => {
  const state = globalThis[i.slot];
  if (!state || state.nonce !== i.nonce || state.source !== i.source || state.blob.size !== i.size) return null;
  const b = new Uint8Array(await state.blob.slice(i.offset, i.offset + i.length).arrayBuffer());
  let bin = ''; for (let k = 0; k < b.length; k += 32768) bin += String.fromCharCode(...b.subarray(k, k + 32768));
  return { nonce: state.nonce, offset: i.offset, size: state.blob.size, data: btoa(bin) };
}`;

/** Only fixed application DOM programs enter this Env-private adapter. */
export class MainChromeFlowSession {
  readonly #opts: MainChromeFlowSessionOptions;
  readonly #root: string;
  readonly #tg = new Map<number, string>();
  readonly #hd = new Map<string, number>();
  readonly #dlA = new Set<string>();
  readonly #dlS = new Map<string, string>();
  readonly #cln = new Set<MainChromeAgentBrowserConnection>();
  #cli?: MainChromeAgentBrowserConnection;
  #ab?: AbortController;
  #op?: Promise<void>;
  #q: Promise<unknown> = Promise.resolve();
  #st: MainChromeFlowConnection = { status: "needs_connection", tabs: [], message: "请启用远程调试并连接 Flow。" };
  #closed = false;
  #gen = 0;
  #next = 1;

  constructor(options: MainChromeFlowSessionOptions) {
    this.#opts = options;
    this.#root = ensurePrivateDir(path.resolve(options.rootDir), { errorMessage: "Main Chrome storage must be a private directory" });
  }

  #set(status: MainChromeFlowConnection["status"], message?: string, tabs: MainChromeFlowTab[] = []): void {
    this.#st = { status, tabs, ...defined({ message }) };
  }
  #snap(): MainChromeFlowConnection { return { ...this.#st, tabs: this.#st.tabs.map((t) => ({ ...t })) }; }
  #ser<T>(op: () => Promise<T>): Promise<T> { const w = this.#q.then(op); return (this.#q = w.then(() => undefined, () => undefined)), w; }
  async #cleanup(c: MainChromeAgentBrowserConnection): Promise<void> { this.#cln.add(c); await c.close(); this.#cln.delete(c); }
  async #lost(c: MainChromeAgentBrowserConnection): Promise<void> {
    if (this.#cli !== c) return;
    this.#cli = undefined; this.#ab?.abort(); this.#ab = undefined;
    this.#set("needs_connection", "主 Chrome 已断开，请重新连接。");
    await this.#cleanup(c);
  }
  #dropLost(): Promise<void> { return this.#cli ? this.#lost(this.#cli).catch(() => {}) : Promise.resolve(); }
  #scopeChanged(message?: string): never { this.#set("needs_review", message); throw new Error("Flow tab is outside the authorized scope"); }
  #setTabUrl(tabId: number, url: string): void { this.#st.tabs = this.#st.tabs.map((e) => (e.id === tabId ? { ...e, url } : e)); }

  async #req(cmd: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    const c = this.#cli; check(c && !this.#closed, "Not connected");
    try {
      const rec = asRecord(await c.request(cmd, this.#ab?.signal, timeoutMs));
      check(this.#cli === c && !this.#closed && rec && Buffer.byteLength(JSON.stringify(rec)) <= MAX_RESULT, "Invalid reply");
      return rec;
    } catch { await this.#lost(c).catch(() => {}); throw new Error("Main Chrome Flow operation was not confirmed"); }
  }

  async #refresh(): Promise<void> {
    const v = await this.#req({ action: "tab_list" });
    check(Array.isArray(v.tabs) && v.tabs.length <= 100, "Invalid tabs");
    const tabs: MainChromeFlowTab[] = [];
    for (const raw of v.tabs) {
      const e = asRecord(raw); check(e, "Invalid tab");
      const url = flowUrl(e.url); if (!url) continue;
      check(typeof e.targetId === "string" && TARGET_ID_RE.test(e.targetId), "Invalid target");
      let id = this.#hd.get(e.targetId);
      if (!id) { id = this.#next++; this.#hd.set(e.targetId, id); this.#tg.set(id, e.targetId); }
      tabs.push({ id, url });
    }
    if (tabs.length) this.#set("ready", undefined, tabs);
    else this.#set("needs_connection", "请在主 Chrome 打开 Flow 项目后重新连接。");
  }

  async open(): Promise<MainChromeFlowConnection> {
    check(!this.#closed, "Session is closed");
    if (this.#op || this.#st.status === "ready") return this.#snap();
    const gen = ++this.#gen;
    this.#set("needs_connection", "请启用远程调试并允许 Kulo 连接。");
    void singleFlight(() => this.#op, (p) => { this.#op = p; }, () => this.#ser(async () => {
      const prev = this.#cli; this.#cli = undefined; this.#ab?.abort();
      if (prev) await this.#cleanup(prev);
      for (const c of this.#cln) await this.#cleanup(c);
      const abort = new AbortController(); this.#ab = abort;
      const client = await (this.#opts.connectionFactory
        ? this.#opts.connectionFactory(this.#root, abort.signal)
        : openMainChromeAgentBrowser(this.#root, abort.signal, this.#opts.runner));
      if (this.#closed || gen !== this.#gen) return this.#cleanup(client);
      this.#cli = client;
      await this.#refresh();
    }).catch(async (err: unknown) => {
      if (gen === this.#gen) await this.#dropLost();
      if (!this.#closed && gen === this.#gen) {
        const isSel = err instanceof FlowTabSelectionError;
        this.#set(isSel ? err.status : "needs_connection", isSel ? err.message : "尚未连接主 Chrome。");
      }
    }));
    return this.#snap();
  }

  async check(): Promise<MainChromeFlowConnection> {
    check(!this.#closed, "Session is closed");
    if (this.#op || !this.#cli) return this.#snap();
    try { await this.#ser(() => this.#refresh()); } catch { await this.#dropLost(); }
    return this.#snap();
  }

  async #bind(tabId: number): Promise<MainChromeFlowTab> {
    const tab = this.#st.tabs.find((e) => e.id === tabId), target = this.#tg.get(tabId);
    check(this.#st.status === "ready" && tab && target, "Main Chrome Flow tab is not authorized");
    const r = await this.#req({ action: "tab_switch", tabId: target });
    if (r.targetId !== target || flowUrl(r.url) !== tab.url || r.revived || r.dialogBlocked) this.#scopeChanged("Flow 标签页已变化。");
    return tab;
  }

  async #eval<T>(tab: MainChromeFlowTab, code: string, input: unknown, root?: string): Promise<T> {
    check(typeof code === "string" && code.length <= 64 * 1024, "Invalid Flow code");
    let enc: string;
    try { enc = JSON.stringify(input ?? null); } catch { throw new Error("Invalid input"); }
    check(Buffer.byteLength(enc) <= MAX_RESULT, "Main Chrome input exceeds limit");
    const nonce = hex(16);
    const script = `(async () => {
      const can = () => location.origin + location.pathname, exp = ${JSON.stringify(tab.url)}, nonce = ${JSON.stringify(nonce)};
      if (can() !== exp) return { nonce, status: 'scope_changed' };
      const value = await (${code})(JSON.parse(${JSON.stringify(enc)})), url = can(), rt = ${JSON.stringify(root ?? null)};
      const ok = rt === null ? url === exp : url.replace(/\\/$/, '') === rt
        || (url.startsWith(rt + '/edit/') && /^${UUID_PATTERN}\\/?$/i.test(url.slice(rt.length + 6)));
      return { nonce, status: ok ? 'ok' : 'scope_changed', value: value === undefined ? null : value, url };
    })()`;
    const reply = (await this.#req({ action: "evaluate", script })).result as { nonce?: unknown; status?: unknown; value?: T; url?: unknown } | undefined;
    if (!reply || reply.nonce !== nonce) { await this.#dropLost(); throw new Error("Main Chrome returned an invalid Flow receipt"); }
    if (reply.status !== "ok" || (root && flowProject(String(reply.url))?.root !== root)) this.#scopeChanged("Flow 标签页已变化。");
    if (root && typeof reply.url === "string") this.#setTabUrl(tab.id, reply.url);
    return reply.value as T;
  }

  run<T>(tabId: number, code: string, input?: unknown): Promise<T> {
    return this.#ser(async () => this.#eval<T>(await this.#bind(tabId), code, input));
  }
  evaluate<T>(tabId: number, code: string, input?: unknown): Promise<T> { return this.run<T>(tabId, code, input); }

  #withProject<R>(tabId: number, projectUrl: string, fn: (tab: MainChromeFlowTab, p: { url: string; root: string }) => Promise<R>): Promise<R> {
    const p = flowProject(projectUrl);
    check(p && p.url.replace(/\/$/, "") === p.root, "Flow navigation is not authorized");
    return this.#ser(async () => {
      const auth = this.#st.tabs.find((t) => t.id === tabId);
      check(auth && flowProject(auth.url)?.root === p.root, "Flow navigation is not authorized");
      return fn(await this.#bind(tabId), p);
    });
  }

  runProjectNavigation<T>(tabId: number, projectUrl: string, code: string, input?: unknown): Promise<{ url: string; value: T }> {
    return this.#withProject(tabId, projectUrl, async (tab, p) => {
      const value = await this.#eval<T>(tab, code, input, p.root);
      return { url: this.#st.tabs.find((e) => e.id === tabId)!.url, value };
    });
  }

  navigateProject(tabId: number, projectUrl: string): Promise<{ url: string }> {
    return this.#withProject(tabId, projectUrl, async (_tab, p) => {
      await this.#req({ action: "navigate", url: p.url, waitUntil: "domcontentloaded" });
      if (flowUrl((await this.#req({ action: "url" })).url) !== p.url) this.#scopeChanged();
      this.#setTabUrl(tabId, p.url);
      return { url: p.url };
    });
  }

  async download(tabId: number, code: string, dest: string, input?: unknown): Promise<FlowMediaDownloadResult> {
    const tab = this.#st.tabs.find((e) => e.id === tabId); check(tab, "Main Chrome Flow tab is not authorized");
    const key = sha256Hex(JSON.stringify([tabId, tab.url, code, input ?? null]));
    if (!this.#dlA.has(key)) {
      this.#dlA.add(key);
      const r = await this.run<{ delivered?: unknown; source?: unknown }>(tabId, code, input);
      if (r?.delivered === true && typeof r.source === "string" && r.source.length < 8192) this.#dlS.set(key, r.source);
    }
    const source = this.#dlS.get(key);
    if (!source) return pendingMedia();
    const https = parseHttpsUrl(source, 8192);
    if (https && (https.hostname === "flow-content.google" || https.hostname === "storage.googleapis.com" || https.hostname.endsWith(".googleusercontent.com"))) {
      return downloadFlowMedia(source, dest, { expectedMediaUrl: https.origin + https.pathname, allowedHosts: [https.hostname], signal: this.#ab?.signal });
    }
    let u: URL; try { u = new URL(source); } catch { return pendingMedia(); }
    if (u.username || u.password || u.protocol !== "blob:" || u.origin !== new URL(tab.url).origin) return pendingMedia();
    const slot = "__kuloMedia_" + hex(16), nonce = hex(16);
    return writeFlowMediaFile(dest, async (openTmp) => {
      const prep = await this.evaluate<{ ready: boolean; size?: number }>(tabId, BLOB_PREP, { source, slot, nonce, limit: MAX_MEDIA });
      if (!prep?.ready || !Number.isSafeInteger(prep.size) || prep.size! < 12 || prep.size! > MAX_MEDIA) return false;
      const fd = openTmp();
      for (let off = 0; off < prep.size!;) {
        const ch = await this.evaluate<{ nonce: string; offset: number; size: number; data: string } | null>(
          tabId, BLOB_CHUNK, { source, slot, nonce, size: prep.size, offset: off, length: MEDIA_CHUNK },
        );
        const bytes = ch && ch.nonce === nonce && ch.offset === off && ch.size === prep.size ? decodeBase64Chunk(ch.data, MEDIA_CHUNK) : null;
        if (!bytes || bytes.length !== Math.min(MEDIA_CHUNK, prep.size! - off)) return false;
        mediaStorage(() => fs.writeFileSync(fd, bytes)); off += bytes.length;
      }
      return true;
    }, async () => {
      if (this.#cli && !this.#closed) await this.evaluate(tabId, `(i) => { if (globalThis[i.slot]?.nonce === i.nonce) delete globalThis[i.slot]; return true; }`, { slot, nonce }).catch(() => {});
    });
  }

  async close(): Promise<void> {
    this.#closed = true; this.#gen++; this.#ab?.abort();
    const c = this.#cli; this.#cli = undefined; this.#set("needs_connection");
    if (c) this.#cln.add(c);
    check(await allSettledOk([...this.#cln].map((p) => this.#cleanup(p))), "Main Chrome Flow connection could not detach");
  }
}

/** Downloads only the selected DOM media URL, with no browser credentials or API fallback. */
export async function downloadFlowMedia(url: string, dest: string, options: FlowMediaDownloadOptions): Promise<FlowMediaDownloadResult> {
  const validate = (v: string): URL | null => {
    const t = parseHttpsUrl(v, 8192);
    return t && options.allowedHosts.includes(t.hostname) && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(t.hostname)
      && !/(?:^|\.)(?:localhost|local|internal)$/i.test(t.hostname) ? t : null;
  };
  let target = validate(url);
  const exp = validate(options.expectedMediaUrl);
  if (!target || !exp || target.origin + target.pathname !== exp.origin + exp.pathname) return pendingMedia();
  return writeFlowMediaFile(dest, async (openTmp) => {
    let res: Response | undefined;
    const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(options.signal ? [options.signal] : [])]);
    for (let r = 0; r <= 3; r++) {
      res = await (options.fetch ?? globalThis.fetch)(target!, {
        method: "GET", redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", headers: { Accept: "video/mp4" }, signal,
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const loc = res.headers.get("location"); await res.body?.cancel();
      target = loc ? validate(new URL(loc, target!).href) : null;
      if (!target || r === 3) return false;
    }
    if (!res?.ok || !res.body || Number(res.headers.get("content-length")) > MAX_MEDIA) { await res?.body?.cancel(); return false; }
    const fd = openTmp(); let size = 0;
    for await (const chunk of res.body) { check((size += chunk.length) <= MAX_MEDIA, "Flow media exceeds limit"); mediaStorage(() => fs.writeFileSync(fd, chunk)); }
    return size >= 12;
  });
}
