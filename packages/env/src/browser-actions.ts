import fs from "node:fs";
import path from "node:path";
import {
  BROWSER_LIVE_CAPABILITY, BROWSER_V2_CAPABILITY, computerUseRpcTimeoutMs, isComputerUseRequest,
  type BrowserProfileMode, type BrowserSurfaceMode, type ComputerLiveStatus, type ComputerUseRequest,
  type ComputerUseResult, type EnvNodeDescriptor, type ExecutionTrustMode,
} from "@kulo/protocol";
import { scopeComputerUseForTarget } from "./bridge-execution-env.js";
import type { BrowserRefMeta } from "./browser-driver.js";
import {
  SANDBOXED_SUBRESOURCE_ABORT_PATTERNS, sanitizeProtectedTabUrl, type BrowserOriginGuard,
} from "./browser-security.js";
import {
  asRecord, check, classifyLiveBrowserError, defined, extractNativeError, hex, readNoFollowText,
  rmTree, SUPPORTED_PLATFORMS, withNoFollowFd,
} from "./computer-browser-host.js";
import { writePrivateJsonAtomic } from "./platform-fs.js";

const DIR_ERR = "Computer-use storage must be a private directory";
const MAX_JPEG_RAW_BYTES = 700_000;
const V2_ONLY_ACTIONS = new Set(["press", "select", "hover", "upload", "tabs", "screenshot", "click_xy", "read_all", "batch"]);
const onlyKeys = (r: Record<string, unknown>, allowed: readonly string[]) => Object.keys(r).every((k) => allowed.includes(k));
export const cleanMeta = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && !v.includes("\0") && v.length > 0 ? v.slice(0, max) : undefined;
export const extractUrlFromData = (data: unknown): string | undefined => {
  const d = asRecord(data);
  const candidate = typeof d?.url === "string" ? d.url : typeof d?.origin === "string" ? d.origin : undefined;
  return candidate && /^(?:https?:\/\/|about:blank|file:)/i.test(candidate) ? candidate : undefined;
};

export interface BrowserSessionRecord {
  world: string; mode: BrowserSurfaceMode; profile: BrowserProfileMode; refs: Map<string, BrowserRefMeta>;
  cleanupRequired: boolean; previewReady?: boolean; launchedOnce?: boolean; routesInstalled?: boolean;
  pinnedTab?: boolean; cdpPort?: number; sandboxed?: boolean; lastUrl?: string;
  unexpectedRestarts: number; usingSysChrome?: boolean; profileDir?: string;
  userInputSeq: number; userActivitySince: number; userInputsSinceReport: number; lastUserInputAt: number;
  userInputWaiters: Set<() => void>;
}

export const makeBrowserSession = (
  init: Partial<BrowserSessionRecord> & { mode: BrowserSurfaceMode; profile: BrowserProfileMode },
): BrowserSessionRecord => ({
  world: "kulo-" + hex(16), refs: new Map(), cleanupRequired: false, unexpectedRestarts: 0,
  userInputSeq: 0, userActivitySince: 0, userInputsSinceReport: 0, lastUserInputAt: 0, userInputWaiters: new Set(), ...init,
});

export function loadBrowserSessionJournal(file: string, sessions: Map<string, BrowserSessionRecord>): string | undefined {
  let st: fs.Stats;
  try { st = fs.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
  check(st.isFile() && !st.isSymbolicLink(), "Managed browser journal must be a regular private file");
  const priv = "Managed browser journal must be private", bad = "Invalid managed browser journal";
  const val = asRecord(JSON.parse(readNoFollowText(file, 16_384, priv, priv))), list = val?.sessions;
  check(val && onlyKeys(val, ["version", "sessions", "meta"]) && (val.version === 1 || val.version === 2)
    && Array.isArray(list) && list.length <= 4 && new Set(list).size === list.length
    && list.every((s) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(s)), bad);
  const meta = val.meta !== undefined ? asRecord(val.meta) : undefined;
  check(val.meta === undefined || meta, bad);
  const known = new Set(list as string[]);
  if (meta) for (const k of Object.keys(meta)) check(known.has(k), bad);
  let owner: string | undefined;
  for (const id of list as string[]) {
    const raw = meta?.[id], e = raw !== undefined ? asRecord(raw) : undefined;
    check(raw === undefined || (e && onlyKeys(e, ["profileDir", "autoConnect", "mode", "profile", "cdpPort"])
      && (e.profileDir === undefined || (typeof e.profileDir === "string" && e.profileDir && e.profileDir.length <= 2048 && !e.profileDir.includes("\0")))
      && (e.autoConnect === undefined || typeof e.autoConnect === "boolean")
      && (e.mode === undefined || e.mode === "managed" || e.mode === "live")
      && (e.profile === undefined || e.profile === "persistent" || e.profile === "ephemeral" || e.profile === "user")
      && (e.cdpPort === undefined || (typeof e.cdpPort === "number" && Number.isSafeInteger(e.cdpPort) && e.cdpPort >= 1 && e.cdpPort <= 65535))), bad);
    const profileDir = typeof e?.profileDir === "string" ? e.profileDir : undefined;
    const mode: BrowserSurfaceMode = e?.mode === "live" || e?.autoConnect === true ? "live" : "managed";
    const profile: BrowserProfileMode = e?.profile === "user" || mode === "live" ? "user"
      : e?.profile === "persistent" || profileDir ? "persistent" : "ephemeral";
    const cdpPort = typeof e?.cdpPort === "number" ? e.cdpPort : undefined;
    sessions.set(id, makeBrowserSession({ mode, profile, cleanupRequired: true, ...defined({ profileDir, cdpPort }) }));
    if (profileDir && !owner) owner = id;
  }
  return owner;
}

export function persistBrowserSessionJournal(file: string, sessions: ReadonlyMap<string, BrowserSessionRecord>): void {
  const meta: Record<string, { mode?: BrowserSurfaceMode; profile?: BrowserProfileMode; profileDir?: string; cdpPort?: number }> = {};
  for (const [id, s] of sessions) {
    meta[id] = defined({ mode: s.mode, profile: s.profile, profileDir: s.profileDir, cdpPort: s.cdpPort });
  }
  const body = { version: 2, sessions: [...sessions.keys()], ...(Object.keys(meta).length ? { meta } : {}) };
  writePrivateJsonAtomic(file, body, { pretty: false, dirErrorMessage: DIR_ERR });
}

const readJpegFile = (file: string): Buffer => withNoFollowFd(file, fs.constants.O_RDONLY, (fd) => {
  const st = fs.fstatSync(fd);
  check(st.isFile() && st.size >= 4, "Invalid screenshot file");
  const buf = fs.readFileSync(fd);
  check(buf[0] === 0xff && buf[1] === 0xd8, "Screenshot is not a valid JPEG image");
  return buf;
});

type ActionCtx = {
  rootDir: string; guard: BrowserOriginGuard; trustMode: ExecutionTrustMode; signal: AbortSignal;
  runCli: (cmd: string[], opts?: { input?: string; timeoutMs?: number }) => Promise<unknown>;
  parseNative: (val: unknown) => { data?: unknown; failure?: ComputerUseResult };
  ok: (data: unknown) => ComputerUseResult;
  err: (code: string, msg: string) => ComputerUseResult;
  probeLive: (cdpPort?: number) => Promise<ComputerLiveStatus>;
};

export async function executeBrowserOpen(
  req: Extract<ComputerUseRequest, { tool: "browser"; action: "open" }>, s: BrowserSessionRecord, ctx: ActionCtx,
): Promise<{ failure?: ComputerUseResult; data?: unknown; url?: string; title?: string }> {
  let rawOpen: { data?: unknown; failure?: ComputerUseResult };
  if (s.mode === "live" && !req.url) {
    try {
      const raw = await ctx.runCli(["batch", "--omit-command", "--bail"], { input: JSON.stringify([["get", "url"], ["get", "title"]]), timeoutMs: 15_000 });
      if (Array.isArray(raw) && asRecord(raw[0])?.success === true) {
        const u = asRecord(asRecord(raw[0])?.result)?.url, t = asRecord(asRecord(raw[1])?.result)?.title;
        rawOpen = { data: { attached: true, ...defined({ url: typeof u === "string" ? u : undefined, title: typeof t === "string" ? t : undefined }) } };
      } else {
        const e = Array.isArray(raw) ? extractNativeError(asRecord(raw[0]) ?? {}) : extractNativeError(asRecord(raw) ?? {});
        rawOpen = { failure: ctx.err(e.code, e.message) };
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to attach to live browser";
      const liveStatus = classifyLiveBrowserError(msg, await ctx.probeLive(s.cdpPort));
      return { failure: { ...ctx.err("LIVE_ATTACH_FAILED", msg), liveStatus } };
    }
  } else if (s.mode === "managed" && s.sandboxed && !s.routesInstalled) {
    const cmds: string[][] = [["open"], ...SANDBOXED_SUBRESOURCE_ABORT_PATTERNS.map((p) => ["network", "route", p, "--abort"]), ["open", req.url!]];
    let handled = false;
    try {
      const raw = await ctx.runCli(["batch", "--omit-command", "--bail"], { input: JSON.stringify(cmds), timeoutMs: 30_000 });
      if (Array.isArray(raw) && raw.length === cmds.length && asRecord(raw.at(-1))?.success === true) {
        s.routesInstalled = true; rawOpen = { data: asRecord(raw.at(-1))?.result ?? {} }; handled = true;
      } else if (Array.isArray(raw) && raw.length === cmds.length && asRecord(raw.at(-1))?.success === false) {
        s.routesInstalled = true;
        const e = extractNativeError(asRecord(raw.at(-1)) ?? {});
        rawOpen = { failure: ctx.err(e.code, e.message) }; handled = true;
      }
    } catch { /* fall back to direct open if batch routing unsupported */ }
    if (!handled) rawOpen = ctx.parseNative(await ctx.runCli(["open", req.url!]));
  } else {
    rawOpen = ctx.parseNative(await ctx.runCli(["open", req.url!]));
  }
  if (rawOpen!.failure) {
    if (s.mode === "live") {
      const liveStatus = classifyLiveBrowserError(rawOpen!.failure.error?.message ?? "", await ctx.probeLive(s.cdpPort));
      return { failure: { ...rawOpen!.failure, liveStatus } };
    }
    return { failure: rawOpen!.failure };
  }
  return { data: rawOpen!.data, url: extractUrlFromData(rawOpen!.data) ?? req.url, title: cleanMeta(asRecord(rawOpen!.data)?.title, 512) };
}

export async function executeBrowserTabs(
  req: Extract<ComputerUseRequest, { tool: "browser"; action: "tabs" }>, s: BrowserSessionRecord, ctx: ActionCtx,
): Promise<{ failure?: ComputerUseResult; data?: unknown; url?: string; title?: string }> {
  const listTabs = async () => {
    const res = ctx.parseNative(await ctx.runCli(["tab", "list"]));
    if (res.failure) return { failure: res.failure };
    const rawTabs = asRecord(res.data)?.tabs;
    return { tabs: Array.isArray(rawTabs) ? rawTabs.map((t) => asRecord(t) ?? {}) : [] };
  };
  if (req.op === "list") {
    const listed = await listTabs();
    if (listed.failure) return { failure: listed.failure };
    const tabs = await Promise.all(listed.tabs!.map(async (t, index) => {
      const rawUrl = typeof t.url === "string" ? t.url : "";
      const isProt = rawUrl ? await ctx.guard.isProtectedUrl(rawUrl, ctx.signal) : false;
      return {
        index, tabId: typeof t.tabId === "string" ? t.tabId : `t${index + 1}`, active: t.active === true,
        ...(isProt ? { kuloOwned: true, url: sanitizeProtectedTabUrl(rawUrl), title: "" }
          : { url: rawUrl, title: typeof t.title === "string" ? t.title : "" }),
      };
    }));
    return { data: { tabs } };
  }
  if (req.op === "new") {
    if (req.url) {
      const chk = await ctx.guard.checkNavigationUrl(req.url, ctx.trustMode, ctx.signal);
      if (!chk.ok) return { failure: ctx.err(chk.code, chk.message) };
    }
    const res = ctx.parseNative(await ctx.runCli(["tab", "new", ...(req.url ? ["--", req.url] : [])]));
    if (res.failure) return { failure: res.failure };
    s.refs.clear();
    return { data: res.data, url: extractUrlFromData(res.data) ?? req.url };
  }
  const listed = await listTabs();
  if (listed.failure) return { failure: listed.failure };
  const tabs = listed.tabs!;
  if (req.op === "select") {
    const target = tabs[req.index!];
    if (!target) return { failure: ctx.err("TAB_NOT_FOUND", `Tab index ${req.index} does not exist.`) };
    const tUrl = typeof target.url === "string" ? target.url : "";
    if (tUrl) {
      const chk = await ctx.guard.checkNavigationUrl(tUrl, ctx.trustMode, ctx.signal, { allowBlank: true });
      if (!chk.ok) return { failure: ctx.err(chk.code, chk.message) };
    }
    const refId = typeof target.tabId === "string" ? target.tabId : typeof target.targetId === "string" ? target.targetId : undefined;
    if (!refId) return { failure: ctx.err("TAB_NOT_FOUND", "Target tab has no valid identifier.") };
    const res = ctx.parseNative(await ctx.runCli(["tab", refId]));
    if (res.failure) return { failure: res.failure };
    s.refs.clear();
    return { data: res.data, url: tUrl || extractUrlFromData(res.data), title: cleanMeta(target.title, 512) };
  }
  let targetRef: string | undefined;
  if (req.index !== undefined) {
    const target = tabs[req.index];
    if (!target) return { failure: ctx.err("TAB_NOT_FOUND", `Tab index ${req.index} does not exist.`) };
    targetRef = typeof target.tabId === "string" ? target.tabId : typeof target.targetId === "string" ? target.targetId : undefined;
  }
  const res = ctx.parseNative(await ctx.runCli(["tab", "close", ...(targetRef ? [targetRef] : [])]));
  if (res.failure) return { failure: res.failure };
  s.refs.clear();
  return { data: res.data };
}

export async function executeBrowserScreenshot(
  req: Extract<ComputerUseRequest, { tool: "browser"; action: "screenshot" }>, s: BrowserSessionRecord, ctx: ActionCtx,
): Promise<ComputerUseResult> {
  const readMeta = async () => {
    let url: string | undefined, title: string | undefined;
    try {
      const raw = await ctx.runCli(["batch", "--omit-command", "--bail"], { input: JSON.stringify([["get", "url"], ["get", "title"]]), timeoutMs: 5_000 });
      if (Array.isArray(raw)) {
        const u = asRecord(asRecord(raw[0])?.result)?.url, t = asRecord(asRecord(raw[1])?.result)?.title;
        if (typeof u === "string") url = u;
        if (typeof t === "string") title = t;
      }
    } catch { /* fallback below */ }
    return { url: url ?? s.lastUrl, title };
  };
  const pre = await readMeta();
  if (pre.url) {
    const chk = await ctx.guard.checkNavigationUrl(pre.url, ctx.trustMode, ctx.signal, { allowBlank: true });
    if (!chk.ok) { s.refs.clear(); return ctx.err(chk.code, chk.message); }
  }
  const tmp = fs.mkdtempSync(path.join(ctx.rootDir, "shot-"));
  try {
    const capture = async (quality: number, full: boolean) => {
      const file = path.join(tmp, `shot-q${quality}.jpg`);
      const raw = ctx.parseNative(await ctx.runCli([
        "screenshot", "--screenshot-format", "jpeg", "--screenshot-quality", String(quality),
        ...(full ? ["--full"] : []), "--", file,
      ]));
      return raw.failure ? { failure: raw.failure } : { buf: readJpegFile(file) };
    };
    let cap = await capture(60, req.fullPage === true);
    if (cap.failure) return cap.failure;
    if (cap.buf!.byteLength > MAX_JPEG_RAW_BYTES) {
      cap = await capture(35, false);
      if (cap.failure) return cap.failure;
      if (cap.buf!.byteLength > MAX_JPEG_RAW_BYTES) return ctx.err("SCREENSHOT_TOO_LARGE", "Screenshot exceeds size limit.");
    }
    const post = await readMeta();
    if (post.url) {
      const chk = await ctx.guard.checkNavigationUrl(post.url, ctx.trustMode, ctx.signal, { allowBlank: true });
      if (!chk.ok) { s.refs.clear(); return ctx.err(chk.code, chk.message); }
      s.lastUrl = post.url;
    }
    const url = cleanMeta(post.url ?? pre.url, 4096), title = cleanMeta(post.title ?? pre.title, 512);
    return {
      ...ctx.ok({ ...defined({ url, title }), bytes: cap.buf!.byteLength }),
      ...defined({ url, title }),
      image: { mimeType: "image/jpeg", data: cap.buf!.toString("base64") },
    };
  } finally { rmTree(tmp); }
}

export async function executeComputerUseWithCompat(opts: {
  closed?: boolean; descriptor?: Pick<EnvNodeDescriptor, "online" | "executionKind" | "platform" | "capabilities">;
  request: ComputerUseRequest; targetMode: ExecutionTrustMode; targetCapabilities?: readonly string[];
  isLocal: boolean; targetPlatform?: string; signal?: AbortSignal;
  sendRpc: (request: ComputerUseRequest, timeoutMs: number, signal?: AbortSignal) => Promise<ComputerUseResult>;
}): Promise<ComputerUseResult> {
  check(!opts.closed, "Env manager is closed");
  check(isComputerUseRequest(opts.request), "Invalid computer-use request");
  if (opts.signal?.aborted) throw Object.assign(new Error("Operation cancelled"), { name: "AbortError" });
  if (opts.descriptor !== undefined || (opts.targetCapabilities === undefined && opts.targetPlatform === undefined)) {
    const d = opts.descriptor;
    check(d?.online, "Computer-use device is offline");
    check(d.executionKind !== "native-device" && SUPPORTED_PLATFORMS.has(d.platform as NodeJS.Platform), "No supported computer-use driver");
    check(d.capabilities.includes(opts.request.tool === "browser" ? "agent-browser" : "agent-desktop"), `Computer-use ${opts.request.tool} not enabled`);
  }
  const caps = opts.targetCapabilities ?? opts.descriptor!.capabilities;
  const request = scopeComputerUseForTarget(opts.request, opts.targetMode, caps, opts.isLocal);
  if (!opts.isLocal && request.tool === "browser") {
    const plat = opts.targetPlatform ?? opts.descriptor!.platform, sid = "sessionId" in request ? request.sessionId : undefined;
    if (request.action === "open" && request.mode === "live" && !caps.includes(BROWSER_LIVE_CAPABILITY)) {
      return { tool: "browser", action: "open", sessionId: sid, platform: plat, ok: false, error: { code: "PEER_UPGRADE_RECOMMENDED", message: "Remote device needs a newer Kulo Env version to attach to a live Chrome browser." } };
    }
    if (V2_ONLY_ACTIONS.has(request.action) && !caps.includes(BROWSER_V2_CAPABILITY)) {
      return { tool: "browser", action: request.action, sessionId: sid, platform: plat, ok: false, error: { code: "PEER_UPGRADE_RECOMMENDED", message: `Remote device needs a newer Kulo Env version to run browser action '${request.action}'.` } };
    }
  }
  return opts.sendRpc(request, computerUseRpcTimeoutMs(request), opts.signal);
}
