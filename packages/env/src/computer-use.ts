import fs from "node:fs";
import path from "node:path";
import {
  BROWSER_L0_CAPABILITY, BROWSER_V2_CAPABILITY, COMPUTER_USE_MAX_RESULT, browserRequestWantsAutoSnapshot, computerUseEnvDeadlineMs,
  isComputerPreviewInputEvent, isComputerUseRequest, isComputerUseResult, type BrowserBatchStep,
  type ComputerPreviewInputEvent, type ComputerPreviewTarget, type ComputerPreviewUpdate, type ComputerUseRequest,
  type ComputerUseResult, type DesktopSystemPermissions, type ExecutionTrustMode,
} from "@kulo/protocol";
import { AgentCliError, runAgentCli, type AgentCliRunner } from "./agent-cli.js";
import {
  browserHandoff, runBrowserDriver, collectInputSecrets, compactBrowserSnapshotData,
  executeBrowserBatch, extractBrowserRefs, normalizeBrowserRef, runSecondaryAutoSnapshot, scrubSecretsInString,
} from "./computer-browser-batch.js";
import {
  allSettledOk, asRecord, buildAgentCliEnv, check, checkMacosChromeBackgroundTasks, defined, enqueueKeyed, hex,
  extractNativeError, readNoFollowText, resolveManagedBrowserExecutable, rmTree, sha256Hex, singleFlight,
  SUPPORTED_PLATFORMS, tmpRoot, type MacosChromeBackgroundTaskState, type ManagedBrowserExecutable,
} from "./computer-browser-host.js";
import { ComputerPreviewService } from "./computer-preview.js";
import { guideMacPermission, macPermissions, openMacosSystemSettings, readComputerPermissions, type MacPermissions } from "./computer-permissions.js";
export { macosDesktopPermissionSettingsUrl } from "./computer-permissions.js";
import { ensurePrivateDir, writePrivateJsonAtomic } from "./platform-fs.js";

export interface ComputerUseServiceOptions {
  rootDir: string; platform?: NodeJS.Platform; runner?: AgentCliRunner; browserEnabled?: boolean; desktopEnabled?: boolean;
  getExecutionTrustMode?: () => ExecutionTrustMode; resolveBrowserExecutable?: () => ManagedBrowserExecutable;
  checkMacosChromeBackgroundTasks?: (signal?: AbortSignal) => Promise<MacosChromeBackgroundTaskState>;
  openSystemSettings?: (url: string, signal?: AbortSignal) => Promise<void>;
  macPermissions?: MacPermissions;
}

type BrowserSession = {
  world: string; refs: Set<string>; cleanupRequired: boolean; previewReady?: boolean; launchedOnce?: boolean; unexpectedRestarts: number;
  usingSysChrome?: boolean; profileDir?: string; autoConnect?: boolean; profileMode?: "persistent" | "ephemeral" | "auto_connect";
};
type DesktopSession = { app: string; windowId?: string; refs: Set<string>; readOnlyReason?: string };

// Only the owner may operate Kulo's own control surfaces. Bind this to
// the observed application, never to a window title or a button's text.
const OWNER_APPS = new Set(["kulo", "io.kulo.desktop", "kulo-owner-auth", "io.kulo.owner-auth"]);
const bidiApp = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
function desktopReadOnlyReason(app: unknown) {
  if (typeof app !== "string" || !app.trim() || /[\x00-\x1f]/.test(app) || bidiApp.test(app)) {
    return "桌面快照没有标明实际应用，只能查看。";
  }
  const parts = app.trim().toLowerCase().split(/[\\/]/).filter(Boolean);
  const owner = parts.some((name, i) => (i === parts.length - 1 || name.endsWith(".app"))
    && OWNER_APPS.has(name.replace(/\.(app|exe)$/, "")));
  return owner ? "Kulo 和本人确认窗口只能查看。可提交变更建议，由本人核对并决定。" : undefined;
}

const BLOCKED_APPS = new Set(["messages", "信息", "消息", "com.apple.mobilesms", "com.apple.ichat", "mail", "邮件", "com.apple.mail"]);
function isBlockedMacosDesktopApp(rawApp: string): boolean {
  const trimmed = rawApp.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const base = lower.split(/[\\/]/).pop() ?? "";
  if (BLOCKED_APPS.has(lower) || BLOCKED_APPS.has(base) || BLOCKED_APPS.has(base.replace(/\.app$/, ""))) return true;
  return lower.split(/[\\/]/).some((seg) => seg.endsWith(".app") && BLOCKED_APPS.has(seg.slice(0, -4)));
}
const OUTPUT_CHARS = 48_000, DIR_ERR = "Computer-use storage must be a private directory";
const ensureDir = (d: string) => ensurePrivateDir(d, { errorMessage: DIR_ERR });
const onlyKeys = (r: Record<string, unknown>, allowed: readonly string[]) => Object.keys(r).every((k) => allowed.includes(k));

export function computerUseConfiguration(value = process.env.KULO_COMPUTER_USE): { browserEnabled: boolean; desktopEnabled: boolean } {
  const tools = (value ?? "browser,desktop").split(",").map((s) => s.trim()).filter(Boolean);
  check(!tools.some((t) => t !== "browser" && t !== "desktop"), "KULO_COMPUTER_USE accepts browser,desktop only");
  return { browserEnabled: tools.includes("browser"), desktopEnabled: tools.includes("desktop") };
}

function desktopRefs(value: unknown): Set<string> {
  const refs = new Set<string>(), stack: unknown[] = [asRecord(value)?.tree];
  for (let n = 0; stack.length && n++ < 50_000;) {
    const cur = stack.pop(), node = Array.isArray(cur) ? (stack.push(...cur), undefined) : asRecord(cur);
    if (typeof node?.ref_id === "string" && /^@s[a-zA-Z0-9_-]+:e[0-9]+$/.test(node.ref_id)) refs.add(node.ref_id);
    if (Array.isArray(node?.children)) stack.push(node.children);
  }
  return refs;
}

export class ComputerUseService {
  readonly rootDir: string;
  readonly #opts: ComputerUseServiceOptions;
  readonly #plat: NodeJS.Platform;
  readonly #run: AgentCliRunner;
  readonly #b = new Map<string, BrowserSession>();
  readonly #d = new Map<string, DesktopSession>();
  readonly #q = new Map<string, Promise<unknown>>();
  readonly #f = new Map<string, number>();
  readonly #ns: string;
  readonly #pv: ComputerPreviewService;
  #lc = new AbortController();
  #gen = 0;
  #closed = false;
  #dirty = false;
  #susp?: Promise<void>;
  #rec?: Promise<void>;
  #owner?: string;
  #btm: { state: MacosChromeBackgroundTaskState; at: number; req?: Promise<MacosChromeBackgroundTaskState> } = { state: "unknown", at: 0 };

  constructor(opts: ComputerUseServiceOptions) {
    this.#opts = opts;
    this.rootDir = ensureDir(path.resolve(opts.rootDir));
    this.#plat = opts.platform ?? process.platform;
    this.#run = opts.runner ?? runAgentCli;
    this.#ns = sha256Hex(this.rootDir).slice(0, 20);
    writePrivateJsonAtomic(this.#p("browser.json"), {
      headed: false, autoConnect: false, noWebmcp: true, noAutoDialog: true, allowFileAccess: false,
      idleTimeout: "12m", maxOutput: OUTPUT_CHARS, downloadPath: ensureDir(this.#p("downloads")),
    }, { pretty: false, fsync: false, dirErrorMessage: DIR_ERR });
    this.#pv = new ComputerPreviewService({
      rootDir: this.rootDir, runner: this.#run,
      browserInvocation: (id) => {
        const s = this.#b.get(id);
        return s?.previewReady && !s.cleanupRequired ? { args: this.#bArgs(id), cwd: this.rootDir, env: this.#env("browser") } : undefined;
      },
      browserDisconnectMessage: (id) => {
        if (!this.#b.get(id)?.usingSysChrome) return undefined;
        void this.#refreshBtm(false).catch(() => {});
        return this.#btm.state === "disallowed" ? "浏览器被 macOS 后台权限终止，请在「允许在后台」开启 Chrome" : undefined;
      },
      desktopTarget: (id) => this.#d.get(id), desktopEnvironment: () => this.#env("desktop"),
      queueDesktop: (work) => { void enqueueKeyed(this.#q, "desktop", () => work().catch(() => undefined)); },
    });
    this.#loadJournal();
    if (this.#b.size) void this.#recover().catch(() => {});
  }

  #p(...parts: string[]): string { return path.join(this.rootDir, ...parts); }
  #bin(): ManagedBrowserExecutable { return this.#opts.resolveBrowserExecutable?.() ?? resolveManagedBrowserExecutable({ platform: this.#plat }); }
  #enabled(tool: "browser" | "desktop"): boolean { return Boolean(tool === "browser" ? this.#opts.browserEnabled : this.#opts.desktopEnabled); }
  #mode(req: ComputerUseRequest): ExecutionTrustMode { return req.executionMode ?? this.#opts.getExecutionTrustMode?.() ?? "sandboxed"; }
  #hasCleanup(): boolean { return [...this.#b.values()].some((s) => s.cleanupRequired); }
  #sysChrome(sel: ManagedBrowserExecutable): boolean {
    return this.#plat === "darwin" && (!sel.executablePath || sel.executablePath.includes("/Google Chrome.app/"));
  }
  #dropDesktop(id: string): void { this.#d.delete(id); rmTree(this.#p("desktop", "sessions", id)); }

  capabilities(): string[] {
    if (!SUPPORTED_PLATFORMS.has(this.#plat)) return [];
    const caps: string[] = [];
    if (this.#enabled("browser")) caps.push("agent-browser", BROWSER_V2_CAPABILITY, BROWSER_L0_CAPABILITY);
    if (this.#enabled("desktop")) caps.push("agent-desktop");
    return caps;
  }

  subscribePreview(t: ComputerPreviewTarget, l: (u: ComputerPreviewUpdate) => void): () => void {
    if (this.#closed || this.#susp || !SUPPORTED_PLATFORMS.has(this.#plat) || !this.#enabled(t.tool)) {
      l({ state: "unavailable", message: "当前设备无法预览" });
      return () => {};
    }
    return this.#pv.subscribe(t, l);
  }

  sendPreviewInput(t: ComputerPreviewTarget, ev: ComputerPreviewInputEvent): boolean {
    return !this.#closed && !this.#susp && SUPPORTED_PLATFORMS.has(this.#plat) && t.tool === "browser"
      && this.#enabled("browser") && isComputerPreviewInputEvent(ev) && this.#pv.sendInput(t, ev);
  }

  async request(req: ComputerUseRequest, isActive: () => boolean = () => true, signal?: AbortSignal): Promise<ComputerUseResult> {
    check(isComputerUseRequest(req), "Invalid computer-use request");
    const gen = this.#gen, isB = req.tool === "browser", sid = "sessionId" in req ? req.sessionId : undefined;
    const fKey = sid ? `${req.tool}:${sid}` : undefined, fence = fKey ? (this.#f.get(fKey) ?? 0) : 0;
    const qKey = isB ? (sid ? `browser:${sid}` : "browser:status") : "desktop";
    const err = (code: string, msg: string) => this.#err(req, code, msg);
    return enqueueKeyed(this.#q, qKey, async () => {
      if (this.#closed || this.#susp || gen !== this.#gen || !isActive() || signal?.aborted
        || (req.action !== "close" && fKey && fence !== (this.#f.get(fKey) ?? 0))) return err("OPERATION_CANCELLED", "Session inactive");
      if (!SUPPORTED_PLATFORMS.has(this.#plat)) return err("PLATFORM_NOT_SUPPORTED", "No native computer-use driver");
      if (req.action !== "close" && !this.#enabled(req.tool)) return err("CAPABILITY_DISABLED", `Enable ${req.tool} in KULO_COMPUTER_USE`);
      const sig = signal ? AbortSignal.any([this.#lc.signal, signal]) : this.#lc.signal;
      try {
        if (isB && req.action !== "status") {
          if (this.#rec) await this.#rec.catch(() => {});
          if (req.action !== "close" && this.#hasCleanup()) {
            try { await this.#recover(); } catch { return err("CLEANUP_PENDING", "Close browser session first"); }
          }
        }
        const active = () => !this.#closed && gen === this.#gen && isActive() && !sig.aborted;
        const val = !isB && (req.action === "permissions" || req.action === "permission-guide") ? await this.#execPerms(req, active, sig)
          : req.action === "status" ? await this.#execStatus(req, active, sig)
          : isB ? await this.#execBrowser(req, active, sig) : await this.#execDesktop(req, active, sig);
        return isComputerUseResult(val, req) ? val : err("INVALID_TOOL_OUTPUT", "Invalid native output");
      } catch (e) {
        if (!isB && (req.action === "snapshot" || req.action === "wait")) this.#pv.clearDesktop(req.sessionId, "unavailable");
        if (sid) {
          const s = isB ? this.#b.get(sid) : this.#d.get(sid);
          s?.refs.clear();
          this.#f.set(fKey!, (this.#f.get(fKey!) ?? 0) + 1);
          if (isB && s) { (s as BrowserSession).cleanupRequired = true; this.#dirty = true; }
        }
        if (e instanceof AgentCliError) return err(e.code, e.message + (isB && sid && this.#b.has(sid) ? "; browser cleanup required" : ""));
        return err("OPERATION_FAILED", "Operation unconfirmed");
      }
    });
  }

  #loadJournal(): void {
    const file = this.#p("browser-sessions.json");
    let st: fs.Stats;
    try { st = fs.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
    check(st.isFile() && !st.isSymbolicLink(), "Managed browser journal must be a regular private file");
    const priv = "Managed browser journal must be private", bad = "Invalid managed browser journal";
    const val = asRecord(JSON.parse(readNoFollowText(file, 16_384, priv, priv))), list = val?.sessions;
    check(val && onlyKeys(val, ["version", "sessions", "meta"]) && val.version === 1
      && Array.isArray(list) && list.length <= 4 && new Set(list).size === list.length
      && list.every((s) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(s)), bad);
    const meta = val.meta !== undefined ? asRecord(val.meta) : undefined;
    check(val.meta === undefined || meta, bad);
    const known = new Set(list as string[]);
    if (meta) for (const k of Object.keys(meta)) check(known.has(k), bad);
    for (const id of list as string[]) {
      const raw = meta?.[id], e = raw !== undefined ? asRecord(raw) : undefined;
      check(raw === undefined || (e && onlyKeys(e, ["profileDir", "autoConnect"])
        && (e.profileDir === undefined || (typeof e.profileDir === "string" && e.profileDir && e.profileDir.length <= 2048 && !e.profileDir.includes("\0")))
        && (e.autoConnect === undefined || typeof e.autoConnect === "boolean")), bad);
      const profileDir = typeof e?.profileDir === "string" ? e.profileDir : undefined;
      const autoConnect = e?.autoConnect === true ? true : undefined;
      const profileMode = autoConnect ? "auto_connect" : profileDir ? "persistent" : undefined;
      this.#b.set(id, { world: "kulo-" + hex(16), refs: new Set(), cleanupRequired: true, unexpectedRestarts: 0, ...defined({ profileDir, autoConnect, profileMode }) });
      if (profileDir && !this.#owner) this.#owner = id;
    }
  }

  #persistJournal(): void {
    const meta: Record<string, { profileDir?: string; autoConnect?: boolean }> = {};
    for (const [id, s] of this.#b) if (s.profileDir || s.autoConnect) meta[id] = defined({ profileDir: s.profileDir, autoConnect: s.autoConnect || undefined });
    const body = { version: 1, sessions: [...this.#b.keys()], ...(Object.keys(meta).length ? { meta } : {}) };
    writePrivateJsonAtomic(this.#p("browser-sessions.json"), body, { pretty: false, dirErrorMessage: DIR_ERR });
  }

  #forgetBrowser(id: string): void {
    const s = this.#b.get(id);
    if (!s) return;
    this.#b.delete(id);
    try { this.#persistJournal(); } catch (e) { s.cleanupRequired = true; this.#b.set(id, s); throw e; }
    if (this.#owner === id) this.#owner = undefined;
    this.#pv.close({ tool: "browser", sessionId: id });
    this.#dirty = this.#hasCleanup();
  }

  #recover(): Promise<void> {
    return singleFlight(() => this.#rec, (p) => { this.#rec = p; }, async () => {
      const ids = [...this.#b].filter(([, s]) => s.cleanupRequired).map(([id]) => id);
      const ok = await allSettledOk(ids.map(async (id) => {
        if (this.#b.get(id)?.autoConnect) return this.#forgetBrowser(id);
        const raw = await this.#run({ tool: "agent-browser", args: [...this.#bArgs(id), "close"], cwd: this.rootDir, env: this.#env("browser"), timeoutMs: 5000 });
        check(!this.#native({ tool: "browser", action: "close", sessionId: id }, raw).failure, "Cleanup unconfirmed");
        this.#forgetBrowser(id);
      }));
      if ((this.#dirty = !ok)) throw new Error("Managed browser sessions could not be closed");
    });
  }

  #refreshBtm(force = false, sig?: AbortSignal): Promise<MacosChromeBackgroundTaskState> {
    if (this.#plat !== "darwin") return Promise.resolve("unknown");
    if (!force && this.#btm.at > 0 && Date.now() - this.#btm.at < 30_000) return Promise.resolve(this.#btm.state);
    const probe = this.#opts.checkMacosChromeBackgroundTasks ?? ((s) => checkMacosChromeBackgroundTasks(this.#plat, s));
    return singleFlight(() => this.#btm.req, (p) => { this.#btm.req = p; },
      () => probe(sig).then((s) => ((this.#btm.state = s), (this.#btm.at = Date.now()), s), () => this.#btm.state));
  }

  #env(tool: ComputerUseRequest["tool"]): NodeJS.ProcessEnv {
    if (tool !== "browser") return buildAgentCliEnv({ AGENT_DESKTOP_HOME: ensureDir(this.#p("desktop")) });
    return buildAgentCliEnv({
      AGENT_BROWSER_SOCKET_DIR: ensureDir(path.join(tmpRoot(), `mab-${this.#ns.slice(0, 12)}`)),
      AGENT_BROWSER_NAMESPACE: process.platform === "win32" ? this.#ns : undefined,
      AGENT_BROWSER_NO_VERSION_CHECK: "1", AGENT_BROWSER_DEFAULT_TIMEOUT: "20000", AGENT_BROWSER_STREAM_QUALITY: "40",
      AGENT_BROWSER_STREAM_MAX_WIDTH: "960", AGENT_BROWSER_STREAM_MAX_HEIGHT: "640",
      AGENT_BROWSER_EXECUTABLE_PATH: this.#bin().executablePath,
    });
  }

  async #call(req: ComputerUseRequest, args: string[], active: () => boolean, signal: AbortSignal, input?: string, timeoutMs = 30_000): Promise<unknown> {
    if (!active()) throw new AgentCliError("CLI_ABORTED", "Operation cancelled");
    const val = await this.#run({
      tool: req.tool === "browser" ? "agent-browser" : "agent-desktop",
      args, cwd: this.rootDir, env: this.#env(req.tool), signal, timeoutMs, ...defined({ input }),
    });
    if (!active()) throw new AgentCliError("CLI_ABORTED", "Operation cancelled");
    let enc: string | undefined;
    try { enc = JSON.stringify(val); } catch { /* non-serializable */ }
    if (!enc || Buffer.byteLength(enc) > COMPUTER_USE_MAX_RESULT - 4096) throw new AgentCliError("CLI_OUTPUT_LIMIT", "Oversized response");
    return val;
  }

  #reply(req: ComputerUseRequest, body: { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }): ComputerUseResult {
    return { tool: req.tool, action: req.action, ...("sessionId" in req ? { sessionId: req.sessionId } : {}), platform: this.#plat, ...body };
  }
  #ok(req: ComputerUseRequest, data: unknown) { return this.#reply(req, { ok: true, data }); }
  #err(req: ComputerUseRequest, code: string, msg: string) { return this.#reply(req, { ok: false, error: { code, message: msg.slice(0, 2000) } }); }

  #native(req: ComputerUseRequest, val: unknown): { data?: unknown; failure?: ComputerUseResult } {
    const n = asRecord(val), ok = req.tool === "browser" ? n?.success : n?.ok;
    if (!n || typeof ok !== "boolean") throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid native response");
    if (!ok) {
      const e = extractNativeError(n);
      if (req.tool === "browser" && e.code === browserHandoff.error.code) return { failure: { ...this.#err(req, e.code, e.message), ...browserHandoff } };
      const msg = "text" in req && req.text ? scrubSecretsInString(e.message, collectInputSecrets([req.text])) : e.message;
      return { failure: this.#err(req, e.code, msg) };
    }
    return { data: n.data };
  }

  async #execPerms(
    req: Extract<ComputerUseRequest, { tool: "desktop"; action: "permissions" | "permission-guide" }>, active: () => boolean, sig: AbortSignal,
  ): Promise<ComputerUseResult> {
    if (req.action === "permission-guide" && this.#plat !== "darwin") return this.#err(req, "PLATFORM_NOT_SUPPORTED", "No macOS permissions on this device");
    const mac = this.#opts.macPermissions ?? macPermissions(this.rootDir);
    const readStates = async (): Promise<ComputerUseResult | DesktopSystemPermissions> => {
      const chk = this.#native(req, await this.#call(req, ["permissions"], active, sig));
      if (chk.failure) return chk.failure;
      const data = await readComputerPermissions(this.#plat, chk.data, mac, sig);
      if (!active()) throw new AgentCliError("OPERATION_CANCELLED", "Permission check cancelled");
      return data;
    };
    const current = await readStates();
    if ("ok" in current) return current;
    if (req.action === "permissions") return this.#ok(req, current);
    const kind = req.kind ?? (current.permissions[0]?.state !== "granted" ? "accessibility" : "screen");
    const item = current.permissions.find((p) => p.kind === kind);
    if (!item || item.state === "unsupported" || item.state === "restricted") return this.#err(req, "PERMISSION_UNAVAILABLE", "Permission unavailable");
    if (item.state === "granted") return this.#ok(req, { ...current, guide: "not_needed" });
    await guideMacPermission(kind, mac, this.#opts.openSystemSettings ?? openMacosSystemSettings, active, sig);
    const fresh = await readStates();
    return "ok" in fresh ? fresh : this.#ok(req, { ...fresh, guide: "started" });
  }

  async #execStatus(req: Extract<ComputerUseRequest, { action: "status" }>, active: () => boolean, sig: AbortSignal): Promise<ComputerUseResult> {
    const args = req.tool === "browser" ? ["--config", this.#p("browser.json"), "--json", "doctor", "--quick", "--offline"] : ["status"];
    const raw = await this.#call(req, args, active, sig);
    if (req.tool !== "browser") { const r = this.#native(req, raw); return r.failure ?? this.#ok(req, { configured: true, installed: true, status: r.data }); }
    const rep = asRecord(raw);
    if (typeof rep?.success !== "boolean" || !Array.isArray(rep.checks)) throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid browser diagnostics");
    const sel = this.#bin(), checks = [...rep.checks];
    const summary = asRecord(rep.summary) ? { ...asRecord(rep.summary)! } : rep.summary;
    if (sel.source === "chrome-for-testing" && sel.executablePath) {
      checks.push({ category: "Chrome", id: "chrome.managed_executable", status: "info", message: `Isolated: ${sel.executablePath}` });
    }
    const usesSys = checks.some((i) => typeof asRecord(i)?.message === "string" && (asRecord(i)!.message as string).includes("/Google Chrome.app/"));
    const btmBad = this.#sysChrome(sel) && (usesSys || sel.executablePath?.includes("/Google Chrome.app/"))
      && (await this.#refreshBtm(true, sig)) === "disallowed";
    if (btmBad) {
      checks.push({ category: "macOS", id: "macos.chrome_background_tasks", status: "warn", message: "Google Chrome background tasks disallowed", fix: "Enable Chrome in Allow in the Background" });
      const s = asRecord(summary);
      if (s && typeof s.warn === "number") s.warn += 1;
    }
    return this.#ok(req, {
      configured: true, installed: true, diagnosticsPassed: rep.success, executionVerified: false,
      cleanupPending: this.#dirty || Boolean(this.#rec),
      ...defined({ managedExecutable: sel.executablePath, backgroundTasksDisallowed: btmBad || undefined }),
      checks, summary,
    });
  }

  #bArgs(id: string): string[] {
    const s = this.#b.get(id);
    return [
      "--config", this.#p("browser.json"), "--session", id, "--json", "--idle-timeout", "5m", "--max-output", String(OUTPUT_CHARS),
      ...(s?.profileDir ? ["--profile", s.profileDir] : []), ...(s?.autoConnect ? ["--auto-connect"] : []),
    ];
  }

  async #checkRestart(s: BrowserSession, action: string, lc: Record<string, unknown> | undefined, sig: AbortSignal) {
    if (action === "close" || !s.launchedOnce || lc?.launched !== true || lc?.reused !== false || lc?.relaunchedBrowser === true) return undefined;
    s.unexpectedRestarts += 1;
    if (action !== "open") s.refs.clear();
    const btm = s.usingSysChrome ? (this.#btm.state !== "unknown" ? this.#btm.state : await this.#refreshBtm(false, sig)) : "unknown";
    const why = btm === "disallowed" ? "macOS Allow in the Background disabled Chrome."
      : s.unexpectedRestarts >= 2 ? `Exited ${s.unexpectedRestarts} times.` : "Re-open URL.";
    return {
      unexpectedRestart: true as const, restartCount: s.unexpectedRestarts,
      ...defined({ cause: btm === "disallowed" ? "macos_chrome_background_tasks_disallowed" : undefined }),
      message: `Managed browser restarted. ${why}`,
    };
  }

  #initBrowser(req: Extract<ComputerUseRequest, { tool: "browser"; action: "open" }>): BrowserSession {
    const usingSysChrome = this.#sysChrome(this.#bin());
    let profileDir: string | undefined, autoConnect: true | undefined, profileMode: BrowserSession["profileMode"], claimed = false;
    if (this.#mode(req) === "trusted") {
      if (process.env.KULO_BROWSER_AUTO_CONNECT === "1") { autoConnect = true; profileMode = "auto_connect"; }
      else if (!this.#owner) {
        const custom = process.env.KULO_BROWSER_PROFILE?.trim();
        profileDir = ensureDir(custom ? path.resolve(custom) : this.#p("browser-profile"));
        profileMode = "persistent"; this.#owner = req.sessionId; claimed = true;
      } else profileMode = "ephemeral";
    }
    const s: BrowserSession = { world: "kulo-" + hex(16), refs: new Set(), cleanupRequired: false, unexpectedRestarts: 0, usingSysChrome, ...defined({ profileDir, autoConnect, profileMode }) };
    this.#b.set(req.sessionId, s);
    try { this.#persistJournal(); } catch (e) {
      this.#b.delete(req.sessionId);
      if (claimed && this.#owner === req.sessionId) this.#owner = undefined;
      throw e;
    }
    if (usingSysChrome && !autoConnect) void this.#refreshBtm(false).catch(() => {});
    return s;
  }

  async #execBrowser(req: Extract<ComputerUseRequest, { tool: "browser"; sessionId: string }>, active: () => boolean, sig: AbortSignal): Promise<ComputerUseResult> {
    const { action, sessionId } = req;
    let s = this.#b.get(sessionId);
    if (action === "close") {
      if (!s) return this.#ok(req, { closed: true });
      if (s.autoConnect) { this.#forgetBrowser(sessionId); return this.#ok(req, { closed: true, detached: true }); }
    }
    if (action === "open" && !s) {
      if (this.#b.size >= 4) return this.#err(req, "SESSION_LIMIT", "Close a browser session first");
      s = this.#initBrowser(req);
    }
    if (!s) return this.#err(req, "SESSION_NOT_FOUND", "Open a browser session first");
    const bArgs = this.#bArgs(sessionId);
    const drive = (steps: BrowserBatchStep[], timeoutMs: number, batch = false) => {
      const deadline = Date.now() + timeoutMs;
      return runBrowserDriver({
        steps, world: s!.world, signal: sig, timeoutMs, batch, active,
        run: (cmd, input) => this.#call(req, [...bArgs, ...cmd], active, sig, input, Math.max(1, deadline - Date.now())),
      });
    };
    if (action === "batch") {
      const res = await executeBrowserBatch({
        request: req, sessionRefs: s.refs, platform: this.#plat,
        runBatch: (steps, ms) => drive(steps, ms, true),
        onLifecycle: (lc) => this.#checkRestart(s!, "batch", lc, sig),
      });
      if (res.ok || asRecord(res.data)?.steps || asRecord(res.data)?.handoffRequired) this.#pv.changed({ tool: "browser", sessionId });
      return res;
    }
    const ref = "ref" in req ? req.ref : "rootRef" in req ? req.rootRef : undefined;
    if (ref !== undefined && !s.refs.has(normalizeBrowserRef(ref))) {
      return { ...this.#err(req, "REF_NOT_AUTHORIZED", "Take a fresh snapshot first"), data: browserHandoff.data };
    }
    const deadlineAt = Date.now() + computerUseEnvDeadlineMs(req);
    const singleText = action === "fill" || action === "type" || action === "set-value";
    if (action !== "get-url" && action !== "get-text" && action !== "read_all") s.refs.clear();
    const { tool: _tool, executionMode: _mode, sessionId: _id, ...step } = req;
    const raw = action === "open" || action === "close"
      ? await this.#call(req, [...bArgs, action, ...(action === "open" ? [req.url] : [])], active, sig)
      : await drive([step as BrowserBatchStep], 30_000);
    const native = this.#native(req, raw);
    if (native.failure) {
      if (native.failure.error?.code === browserHandoff.error.code) {
        s.refs.clear();
        this.#pv.changed({ tool: "browser", sessionId });
      }
      return native.failure;
    }
    const reset = await this.#checkRestart(s, action, asRecord(asRecord(native.data)?.lifecycle), sig);
    if (action === "open") { s.previewReady = true; s.launchedOnce = true; }
    if (action === "close") this.#forgetBrowser(sessionId);
    if (action === "snapshot") s.refs = extractBrowserRefs(native.data);
    if (action !== "close") this.#pv.changed({ tool: "browser", sessionId });
    const wantsAuto = browserRequestWantsAutoSnapshot(req);
    const rawMain = action === "snapshot" || action === "read_all"
      ? compactBrowserSnapshotData(native.data, { stripLifecycle: action === "read_all" }) : native.data;
    const base = singleText
      ? { actionAccepted: true, ...defined({ observationRequired: wantsAuto ? undefined : true, sessionReset: reset }) }
      : reset && asRecord(rawMain) ? { ...asRecord(rawMain)!, sessionReset: reset } : rawMain;
    let payload: unknown = action === "open" && s.profileMode && asRecord(base) ? { ...asRecord(base)!, profileMode: s.profileMode } : base;
    if (wantsAuto && !(reset && action !== "open")) {
      payload = await runSecondaryAutoSnapshot({
        request: req, mainData: payload, deadlineAt, active, signal: sig,
        runSnapshot: async (mode, ms) => this.#native(req, await drive([{ action:"snapshot", mode }], ms)),
        onRefs: (refs) => { s!.refs = refs; },
      });
    }
    if (asRecord(payload)?.handoffRequired) {
      s.refs.clear();
      return { ...this.#err(req, browserHandoff.error.code, browserHandoff.error.message), ...browserHandoff };
    }
    return this.#ok(req, payload);
  }

  async #execDesktop(req: Extract<ComputerUseRequest, { tool: "desktop"; sessionId: string }>, active: () => boolean, sig: AbortSignal): Promise<ComputerUseResult> {
    const { action, sessionId } = req;
    if (action === "close") { this.#pv.close({ tool: "desktop", sessionId }); this.#dropDesktop(sessionId); return this.#ok(req, { closed: true }); }
    const deny = (code: string, message: string) => {
      this.#pv.clearDesktop(sessionId, "unavailable");
      this.#dropDesktop(sessionId);
      return this.#err(req, code, message);
    };
    const sandboxed = this.#mode(req) !== "trusted";
    const checkApp = (app: unknown) => {
      if (!sandboxed) return;
      if (desktopReadOnlyReason(app)) return deny("DESKTOP_ACCESS_DENIED", "未能确认可访问的目标应用。");
      if (this.#plat === "darwin" && typeof app === "string" && isBlockedMacosDesktopApp(app)) {
        return deny("APPLICATION_CONNECTION_REQUIRED", "Use kulo_connection_use for Messages/Mail");
      }
    };
    if (bidiApp.test(req.app)) return deny("INVALID_INPUT", "Invalid bidi characters");
    const blocked = checkApp(req.app);
    if (blocked) return blocked;
    if ("text" in req && Buffer.byteLength(req.text) > 10_000) return this.#err(req, "INVALID_INPUT", "Desktop text exceeds 10,000 bytes");
    const isSnap = action === "snapshot" || action === "wait", s = this.#d.get(sessionId);
    if (!isSnap && s?.app === req.app && s.readOnlyReason) return this.#err(req, "DESKTOP_READ_ONLY", s.readOnlyReason);
    if (!isSnap && (!s || s.app !== req.app || !("ref" in req) || !s.refs.has(req.ref))) return this.#err(req, "REF_NOT_AUTHORIZED", "Take a fresh snapshot first");
    if (isSnap && !s && this.#d.size >= 16) return this.#err(req, "SESSION_LIMIT", "Close a desktop session first");
    let args: string[], input: string | undefined;
    if (isSnap) {
      s?.refs.clear(); this.#d.delete(sessionId);
      if (s?.app !== req.app) this.#pv.clearDesktop(sessionId, "connecting");
      args = ["--session", sessionId, "snapshot", "--app", req.app, "--compact",
        ...(action === "wait" ? ["-w", req.text, "--wait-timeout", String(req.timeoutMs ?? 5_000)] : [])];
    } else {
      s!.refs.clear();
      args = action === "scroll"
        ? ["--session", sessionId, "scroll", req.ref, "--direction", req.direction, "--amount", String(req.amount ?? 3)]
        : ["--session", sessionId, action, req.ref, ...("text" in req ? ((input = req.text), ["--stdin"]) : [])];
    }
    const native = this.#native(req, await this.#call(req, args, active, sig, input));
    if (native.failure) {
      if (isSnap) {
        const denied = native.failure.error?.code === "PERM_DENIED";
        this.#pv.clearDesktop(sessionId, "unavailable", denied ? { message: "需要辅助功能权限才能读取应用窗口", permissionRequired: "accessibility" } : undefined);
      }
      return native.failure;
    }
    if (isSnap) {
      // The frontmost app can change while the driver waits. Validate the
      // observed target before publishing any tree, refs or preview binding.
      const snapshot = asRecord(native.data);
      const observed = typeof snapshot?.app === "string" && snapshot.app.trim().toLowerCase() !== "frontmost" ? snapshot.app : undefined;
      const denied = checkApp(observed);
      if (denied) return denied;
      const readOnlyReason = sandboxed ? undefined : desktopReadOnlyReason(observed) ?? desktopReadOnlyReason(req.app);
      const id = asRecord(snapshot?.window)?.id;
      const windowId = typeof id === "string" && id.length > 0 && id.length <= 256 && !/[\x00-\x1f]/.test(id) ? id : undefined;
      this.#d.set(sessionId, { app: req.app, ...defined({ windowId, readOnlyReason }),
        refs: readOnlyReason ? new Set<string>() : desktopRefs(snapshot) });
      if (readOnlyReason) native.data = { ...snapshot, readOnly: true, reason: readOnlyReason };
    }
    this.#pv.changed({ tool: "desktop", sessionId });
    return this.#ok(req, isSnap ? native.data : { actionAccepted: true, observationRequired: true });
  }

  suspend(): Promise<void> {
    return singleFlight(() => this.#susp, (p) => { this.#susp = p; if (!p) this.#lc = new AbortController(); }, async () => {
      this.#gen++; this.#pv.suspend(); this.#lc.abort();
      const desktopIds = [...this.#d.keys()];
      for (const s of this.#b.values()) { s.cleanupRequired = true; s.refs.clear(); }
      for (const s of this.#d.values()) s.refs.clear();
      const ok = await allSettledOk([this.#recover(), ...desktopIds.map(async (id) => this.#dropDesktop(id))]);
      if ((this.#dirty = !ok)) throw new Error("Managed browser sessions could not be closed");
    });
  }
  async close(): Promise<void> { this.#closed = true; await this.suspend(); }
}
