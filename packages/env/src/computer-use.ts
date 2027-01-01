import path from "node:path";
import {
  BROWSER_LIVE_CAPABILITY, BROWSER_V2_CAPABILITY, COMPUTER_USE_MAX_RESULT,
  browserRequestWantsAutoSnapshot, computerUseEnvDeadlineMs, isComputerPreviewInputEvent,
  isComputerProtectedOriginsConfig, isComputerUseRequest, isComputerUseResult,
  type BrowserBatchStep, type BrowserProfileMode, type BrowserSnapshotMode, type BrowserSurfaceMode,
  type ComputerLiveStatus, type ComputerPreviewInputEvent, type ComputerPreviewQuality,
  type ComputerPreviewTarget, type ComputerPreviewUpdate, type ComputerProtectedOriginsConfig,
  type ComputerUseRequest, type ComputerUseResult, type ComputerUserActivity,
  type DesktopSystemPermissions, type ExecutionTrustMode,
} from "@kulo/protocol";
import { AgentCliError, runAgentCli, type AgentCliRunner } from "./agent-cli.js";
import {
  cleanMeta, executeBrowserOpen, executeBrowserScreenshot, executeBrowserTabs,
  extractUrlFromData, loadBrowserSessionJournal, makeBrowserSession, persistBrowserSessionJournal,
  type BrowserSessionRecord,
} from "./browser-actions.js";
import {
  atRef, cleanSnapshot, collectInputSecrets, compactBrowserSnapshotData, executeBrowserBatch,
  extractBrowserRefMeta, isStaleRefError, normalizeBrowserRef, runNativeBrowserStep,
  runSecondaryAutoSnapshot, scrubSecretsDeep, scrubSecretsInString,
} from "./browser-driver.js";
import { BrowserOriginGuard, validateUploadFiles, type HostLookupFn } from "./browser-security.js";
import {
  allSettledOk, asRecord, buildAgentCliEnv, check, checkMacosChromeBackgroundTasks,
  defined, enqueueKeyed, extractNativeError, probeLiveBrowserStatus,
  resolveManagedBrowserExecutable, rmTree, sha256Hex, singleFlight,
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
  allowedUploadDirs?: readonly string[];
  lookupHost?: HostLookupFn;
  probeLiveBrowser?: (opts: { executionMode: ExecutionTrustMode; cdpPort?: number; signal?: AbortSignal }) => Promise<ComputerLiveStatus>;
}

type DesktopSession = { app: string; windowId?: string; refs: Set<string>; readOnlyReason?: string };

const OWNER_APPS = new Set(["kulo", "io.kulo.desktop", "kulo-owner-auth", "io.kulo.owner-auth"]);
const BLOCKED_APPS = new Set(["messages", "信息", "消息", "com.apple.mobilesms", "com.apple.ichat", "mail", "邮件", "com.apple.mail"]);
const bidiApp = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const OUTPUT_CHARS = 48_000, DIR_ERR = "Computer-use storage must be a private directory";
const USER_QUIESCE_MS = 1_500, USER_YIELD_MAX_MS = 5_000;
const ensureDir = (d: string) => ensurePrivateDir(d, { errorMessage: DIR_ERR });

function desktopReadOnlyReason(app: unknown) {
  if (typeof app !== "string" || !app.trim() || /[\x00-\x1f]/.test(app) || bidiApp.test(app)) {
    return "桌面快照没有标明实际应用，只能查看。";
  }
  const parts = app.trim().toLowerCase().split(/[\\/]/).filter(Boolean);
  const owner = parts.some((name, i) => (i === parts.length - 1 || name.endsWith(".app")) && OWNER_APPS.has(name.replace(/\.(app|exe)$/, "")));
  return owner ? "Kulo 和本人确认窗口只能查看。可提交变更建议，由本人核对并决定。" : undefined;
}

function isBlockedMacosDesktopApp(rawApp: string): boolean {
  const trimmed = rawApp.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase(), base = lower.split(/[\\/]/).pop() ?? "";
  if (BLOCKED_APPS.has(lower) || BLOCKED_APPS.has(base) || BLOCKED_APPS.has(base.replace(/\.app$/, ""))) return true;
  return lower.split(/[\\/]/).some((seg) => seg.endsWith(".app") && BLOCKED_APPS.has(seg.slice(0, -4)));
}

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
  readonly #guard: BrowserOriginGuard;
  readonly #b = new Map<string, BrowserSessionRecord>();
  readonly #d = new Map<string, DesktopSession>();
  readonly #q = new Map<string, Promise<unknown>>();
  readonly #f = new Map<string, number>();
  readonly #streamPorts = new Map<string, number>();
  readonly #ns: string;
  readonly #pv: ComputerPreviewService;
  #lc = new AbortController();
  #gen = 0;
  #closed = false;
  #susp?: Promise<void>;
  #rec?: Promise<void>;
  #owner?: string;
  #btm: { state: MacosChromeBackgroundTaskState; at: number; req?: Promise<MacosChromeBackgroundTaskState> } = { state: "unknown", at: 0 };

  constructor(opts: ComputerUseServiceOptions) {
    this.#opts = opts;
    this.rootDir = ensureDir(path.resolve(opts.rootDir));
    this.#plat = opts.platform ?? process.platform;
    this.#run = opts.runner ?? runAgentCli;
    this.#guard = new BrowserOriginGuard({ lookupHost: opts.lookupHost });
    this.#ns = sha256Hex(this.rootDir).slice(0, 20);
    writePrivateJsonAtomic(this.#p("browser.json"), {
      headed: false, autoConnect: false, noWebmcp: true, noAutoDialog: true, allowFileAccess: false,
      idleTimeout: "20m", maxOutput: OUTPUT_CHARS, downloadPath: ensureDir(this.#p("downloads")),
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
      onStreamPort: (id, port) => {
        const prev = this.#streamPorts.get(id);
        if (prev !== undefined && prev !== port) { this.#streamPorts.delete(id); this.#guard.removeLocalProtectedPort(prev); }
        if (port !== undefined) { this.#streamPorts.set(id, port); this.#guard.addLocalProtectedPort(port); }
      },
      desktopTarget: (id) => this.#d.get(id), desktopEnvironment: () => this.#env("desktop"),
      queueDesktop: (work) => { void enqueueKeyed(this.#q, "desktop", () => work().catch(() => undefined)); },
    });
    this.#owner = loadBrowserSessionJournal(this.#p("browser-sessions.json"), this.#b);
    if (this.#b.size) void this.#recover().catch(() => {});
  }

  #p(...parts: string[]): string { return path.join(this.rootDir, ...parts); }
  #bin(): ManagedBrowserExecutable { return this.#opts.resolveBrowserExecutable?.() ?? resolveManagedBrowserExecutable({ platform: this.#plat }); }
  #enabled(tool: "browser" | "desktop"): boolean { return Boolean(tool === "browser" ? this.#opts.browserEnabled : this.#opts.desktopEnabled); }
  #mode(req: ComputerUseRequest): ExecutionTrustMode { return req.executionMode ?? this.#opts.getExecutionTrustMode?.() ?? "sandboxed"; }
  #anyDirty(): boolean { return [...this.#b.values()].some((s) => s.cleanupRequired); }
  #sysChrome(sel: ManagedBrowserExecutable): boolean {
    return this.#plat === "darwin" && (!sel.executablePath || sel.executablePath.includes("/Google Chrome.app/"));
  }
  #dropDesktop(id: string): void { this.#d.delete(id); rmTree(this.#p("desktop", "sessions", id)); }

  setProtectedOrigins(config: ComputerProtectedOriginsConfig): void {
    if (isComputerProtectedOriginsConfig(config)) this.#guard.setConfig(config);
  }
  addLocalProtectedPort(port: number): void { this.#guard.addLocalProtectedPort(port); }
  removeLocalProtectedPort(port: number): void { this.#guard.removeLocalProtectedPort(port); }

  capabilities(): string[] {
    if (!SUPPORTED_PLATFORMS.has(this.#plat)) return [];
    const caps: string[] = [];
    if (this.#enabled("browser")) caps.push("agent-browser", BROWSER_V2_CAPABILITY, BROWSER_LIVE_CAPABILITY);
    if (this.#enabled("desktop")) caps.push("agent-desktop");
    return caps;
  }

  subscribePreview(t: ComputerPreviewTarget, l: (u: ComputerPreviewUpdate) => void, options?: { quality?: ComputerPreviewQuality }): () => void {
    if (this.#closed || this.#susp || !SUPPORTED_PLATFORMS.has(this.#plat) || !this.#enabled(t.tool)) {
      l({ state: "unavailable", message: "当前设备无法预览" });
      return () => {};
    }
    return this.#pv.subscribe(t, l, options);
  }

  setPreviewQuality(t: ComputerPreviewTarget, quality: ComputerPreviewQuality): void {
    if (!this.#closed && !this.#susp) this.#pv.setQuality(t, quality);
  }

  sendPreviewInput(t: ComputerPreviewTarget, ev: ComputerPreviewInputEvent): boolean {
    const sent = !this.#closed && !this.#susp && SUPPORTED_PLATFORMS.has(this.#plat) && t.tool === "browser"
      && this.#enabled("browser") && isComputerPreviewInputEvent(ev) && this.#pv.sendInput(t, ev);
    if (sent) {
      const s = this.#b.get(t.sessionId);
      if (s) {
        const now = Date.now();
        s.userInputSeq += 1;
        if (s.userInputsSinceReport === 0) s.userActivitySince = now;
        s.userInputsSinceReport += 1;
        s.lastUserInputAt = now;
        s.refs.clear();
        for (const w of s.userInputWaiters) w();
      }
    }
    return sent;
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
        if (isB && req.action !== "status" && this.#rec) {
          if ((sid && this.#b.get(sid)?.cleanupRequired) || (req.action === "open" && this.#b.size >= 4)) await this.#rec.catch(() => {});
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
          if (isB && s) (s as BrowserSessionRecord).cleanupRequired = true;
        }
        return e instanceof AgentCliError ? err(e.code, e.message) : err("OPERATION_FAILED", e instanceof Error ? e.message : "Operation unconfirmed");
      }
    });
  }

  #persistJournal(): void { persistBrowserSessionJournal(this.#p("browser-sessions.json"), this.#b); }
  #forgetBrowser(id: string): void {
    const s = this.#b.get(id);
    if (!s) return;
    this.#b.delete(id);
    try { this.#persistJournal(); } catch (e) { s.cleanupRequired = true; this.#b.set(id, s); throw e; }
    if (this.#owner === id) this.#owner = undefined;
    this.#pv.close({ tool: "browser", sessionId: id });
  }

  async #resetDirtySession(id: string): Promise<void> {
    const s = this.#b.get(id);
    if (!s || !s.cleanupRequired) return;
    if (s.mode === "live") { s.cleanupRequired = false; s.refs.clear(); return; }
    try {
      await this.#run({ tool: "agent-browser", args: [...this.#bArgs(id), "close"], cwd: this.rootDir, env: this.#env("browser"), timeoutMs: 5_000 });
    } catch { /* best-effort teardown of errored managed daemon */ }
    s.cleanupRequired = false; s.refs.clear(); s.launchedOnce = false; s.routesInstalled = false;
  }

  #recover(): Promise<void> {
    return singleFlight(() => this.#rec, (p) => { this.#rec = p; }, async () => {
      const ids = [...this.#b].filter(([, s]) => s.cleanupRequired).map(([id]) => id);
      const ok = await allSettledOk(ids.map(async (id) => {
        if (this.#b.get(id)?.mode === "live") return this.#forgetBrowser(id);
        const raw = await this.#run({ tool: "agent-browser", args: [...this.#bArgs(id), "close"], cwd: this.rootDir, env: this.#env("browser"), timeoutMs: 5000 });
        check(!this.#native({ tool: "browser", action: "close", sessionId: id }, raw).failure, "Cleanup unconfirmed");
        this.#forgetBrowser(id);
      }));
      if (!ok) throw new Error("Managed browser sessions could not be closed");
    });
  }

  #refreshBtm(force = false, sig?: AbortSignal): Promise<MacosChromeBackgroundTaskState> {
    if (this.#plat !== "darwin") return Promise.resolve("unknown");
    if (!force && this.#btm.at > 0 && Date.now() - this.#btm.at < 30_000) return Promise.resolve(this.#btm.state);
    const probe = this.#opts.checkMacosChromeBackgroundTasks ?? ((s) => checkMacosChromeBackgroundTasks(this.#plat, s));
    return singleFlight(() => this.#btm.req, (p) => { this.#btm.req = p; },
      () => probe(sig).then((s) => ((this.#btm.state = s), (this.#btm.at = Date.now()), s), () => this.#btm.state));
  }

  #env(tool: ComputerUseRequest["tool"], extra?: Record<string, string>): NodeJS.ProcessEnv {
    if (tool !== "browser") return buildAgentCliEnv({ AGENT_DESKTOP_HOME: ensureDir(this.#p("desktop")) });
    return buildAgentCliEnv({
      AGENT_BROWSER_SOCKET_DIR: ensureDir(path.join(tmpRoot(), `mab-${this.#ns.slice(0, 12)}`)),
      AGENT_BROWSER_NAMESPACE: process.platform === "win32" ? this.#ns : undefined,
      AGENT_BROWSER_NO_VERSION_CHECK: "1", AGENT_BROWSER_DEFAULT_TIMEOUT: "20000", AGENT_BROWSER_STREAM_QUALITY: "50",
      AGENT_BROWSER_STREAM_MAX_WIDTH: "1280", AGENT_BROWSER_STREAM_MAX_HEIGHT: "800",
      AGENT_BROWSER_EXECUTABLE_PATH: this.#bin().executablePath, ...extra,
    });
  }

  async #call(req: ComputerUseRequest, args: string[], active: () => boolean, signal: AbortSignal, input?: string, timeoutMs = 30_000, envOverride?: Record<string, string>): Promise<unknown> {
    if (!active()) throw new AgentCliError("CLI_ABORTED", "Operation cancelled");
    const val = await this.#run({
      tool: req.tool === "browser" ? "agent-browser" : "agent-desktop",
      args, cwd: this.rootDir, env: this.#env(req.tool, envOverride), signal, timeoutMs, ...defined({ input }),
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
      const msg = "text" in req && req.text ? scrubSecretsInString(e.message, collectInputSecrets([req.text])) : e.message;
      return { failure: this.#err(req, e.code, msg) };
    }
    return { data: n.data };
  }

  #probeLive(executionMode: ExecutionTrustMode, cdpPort: number | undefined, sig?: AbortSignal): Promise<ComputerLiveStatus> {
    if (this.#opts.probeLiveBrowser) return this.#opts.probeLiveBrowser({ executionMode, cdpPort, signal: sig });
    return probeLiveBrowserStatus({ platform: this.#plat, executionMode, cdpPort, signal: sig });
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
    const btmBad = this.#sysChrome(sel) && (usesSys || sel.executablePath?.includes("/Google Chrome.app/")) && (await this.#refreshBtm(true, sig)) === "disallowed";
    if (btmBad) {
      checks.push({ category: "macOS", id: "macos.chrome_background_tasks", status: "warn", message: "Google Chrome background tasks disallowed", fix: "Enable Chrome in Allow in the Background" });
      const s = asRecord(summary);
      if (s && typeof s.warn === "number") s.warn += 1;
    }
    const liveStatus = await this.#probeLive(this.#mode(req), undefined, sig);
    return {
      ...this.#ok(req, {
        configured: true, installed: true, diagnosticsPassed: rep.success, executionVerified: false,
        cleanupPending: this.#anyDirty() || Boolean(this.#rec), live: liveStatus,
        ...defined({ managedExecutable: sel.executablePath, backgroundTasksDisallowed: btmBad || undefined }),
        checks, summary,
      }),
      liveStatus,
    };
  }

  #bArgs(id: string): string[] {
    const s = this.#b.get(id);
    if (s?.mode === "live") {
      return [
        "--config", this.#p("browser.json"), "--session", id, "--json", "--idle-timeout", "30m", "--max-output", String(OUTPUT_CHARS),
        ...(s.cdpPort ? ["--cdp", String(s.cdpPort)] : ["--auto-connect"]),
        s.pinnedTab ? "--pin-tab" : "--no-pin-tab",
      ];
    }
    return [
      "--config", this.#p("browser.json"), "--session", id, "--json", "--idle-timeout", "20m", "--max-output", String(OUTPUT_CHARS),
      ...(s?.profileDir ? ["--profile", s.profileDir] : []),
      ...(s?.sandboxed ? ["--args", "--webrtc-ip-handling-policy=disable_non_proxied_udp"] : []),
    ];
  }

  async #checkRestart(s: BrowserSessionRecord, action: string, lc: Record<string, unknown> | undefined, sig: AbortSignal) {
    if (action === "close" || s.mode === "live" || !s.launchedOnce || lc?.launched !== true || lc?.reused !== false || lc?.relaunchedBrowser === true) return undefined;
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

  #initBrowser(req: Extract<ComputerUseRequest, { tool: "browser"; action: "open" }>, trustMode: ExecutionTrustMode): BrowserSessionRecord {
    const mode: BrowserSurfaceMode = req.mode ?? "managed";
    const usingSysChrome = mode === "managed" && this.#sysChrome(this.#bin());
    let profile: BrowserProfileMode, profileDir: string | undefined, claimed = false;
    if (mode === "live") profile = "user";
    else if (trustMode === "sandboxed" || req.profile === "ephemeral") profile = "ephemeral";
    else if (!this.#owner) { profileDir = ensureDir(this.#p("browser-profile")); profile = "persistent"; this.#owner = req.sessionId; claimed = true; }
    else profile = "ephemeral";
    const s = makeBrowserSession({
      mode, profile, usingSysChrome, sandboxed: mode === "managed" && trustMode === "sandboxed",
      pinnedTab: mode === "live" && Boolean(req.url), ...defined({ profileDir, cdpPort: mode === "live" ? req.cdpPort : undefined }),
    });
    this.#b.set(req.sessionId, s);
    try { this.#persistJournal(); } catch (e) {
      this.#b.delete(req.sessionId);
      if (claimed && this.#owner === req.sessionId) this.#owner = undefined;
      throw e;
    }
    if (usingSysChrome) void this.#refreshBtm(false).catch(() => {});
    return s;
  }

  async #softYieldForUser(s: BrowserSessionRecord, sig: AbortSignal): Promise<number> {
    if (!s.lastUserInputAt || Date.now() - s.lastUserInputAt >= USER_QUIESCE_MS) return 0;
    const started = Date.now(), hardEnd = started + USER_YIELD_MAX_MS;
    while (!sig.aborted) {
      const now = Date.now(), sinceInput = now - s.lastUserInputAt;
      if (sinceInput >= USER_QUIESCE_MS || now >= hardEnd) break;
      const waitMs = Math.min(USER_QUIESCE_MS - sinceInput, hardEnd - now);
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(t); sig.removeEventListener("abort", done); resolve(); };
        const t = setTimeout(done, waitMs).unref();
        sig.addEventListener("abort", done, { once: true });
      });
    }
    return Math.max(0, Date.now() - started);
  }

  #takeUserActivity(s: BrowserSessionRecord): ComputerUserActivity | undefined {
    if (s.userInputsSinceReport <= 0) return undefined;
    const out: ComputerUserActivity = { since: s.userActivitySince, inputs: s.userInputsSinceReport, lastAt: s.lastUserInputAt };
    s.userInputsSinceReport = 0; s.userActivitySince = 0;
    return out;
  }

  async #verifyActiveUrl(
    req: Extract<ComputerUseRequest, { tool: "browser"; sessionId: string }>, s: BrowserSessionRecord,
    trustMode: ExecutionTrustMode, candidateUrl: string | undefined, active: () => boolean, sig: AbortSignal, allowBlank = false,
  ): Promise<{ blocked?: ComputerUseResult; url?: string; title?: string }> {
    let url = candidateUrl, title: string | undefined;
    if (!url) {
      try {
        const raw = this.#native(req, await this.#call(req, [...this.#bArgs(req.sessionId), "get", "url"], active, sig, undefined, 5_000));
        if (!raw.failure) {
          const d = asRecord(raw.data);
          if (typeof d?.url === "string") url = d.url;
          if (typeof d?.title === "string") title = d.title;
        }
      } catch { /* fall back to last known URL */ }
    }
    const effectiveUrl = url ?? s.lastUrl;
    if (effectiveUrl) {
      const chk = await this.#guard.checkNavigationUrl(effectiveUrl, trustMode, sig, { allowBlank });
      if (!chk.ok) { s.refs.clear(); return { blocked: this.#err(req, chk.code, chk.message) }; }
      if (url) s.lastUrl = url;
    }
    return defined({ url: cleanMeta(url, 4096), title: cleanMeta(title, 512) });
  }

  async #execBrowser(req: Extract<ComputerUseRequest, { tool: "browser"; sessionId: string }>, active: () => boolean, sig: AbortSignal): Promise<ComputerUseResult> {
    const { action, sessionId } = req, trustMode = this.#mode(req);
    let s = this.#b.get(sessionId), wasReset = false;
    if (action === "close") {
      if (!s) return this.#ok(req, { closed: true });
      if (s.mode === "live") { this.#forgetBrowser(sessionId); return this.#ok(req, { closed: true, detached: true }); }
      const raw = this.#native(req, await this.#call(req, [...this.#bArgs(sessionId), "close"], active, sig));
      if (raw.failure) return raw.failure;
      this.#forgetBrowser(sessionId);
      return this.#ok(req, raw.data ?? { closed: true });
    }
    if (s?.cleanupRequired) { await this.#resetDirtySession(sessionId); wasReset = true; }
    if (action === "open") {
      const targetMode: BrowserSurfaceMode = req.mode ?? s?.mode ?? "managed";
      if (targetMode === "live" && trustMode !== "trusted") {
        return { ...this.#err(req, "REQUIRES_TRUSTED_MODE", "Live browser mode requires trusted execution mode."), liveStatus: { state: "requires_trusted_mode", checkedAt: Date.now() } };
      }
      if (req.profile === "persistent" && trustMode !== "trusted") {
        return this.#err(req, "REQUIRES_TRUSTED_MODE", "Persistent browser profile requires trusted execution mode.");
      }
      if (req.url) {
        const chk = await this.#guard.checkNavigationUrl(req.url, trustMode, sig);
        if (!chk.ok) return this.#err(req, chk.code, chk.message);
      }
      if (s && req.mode && req.mode !== s.mode) {
        if (s.mode === "managed") { try { await this.#call(req, [...this.#bArgs(sessionId), "close"], active, sig, undefined, 5_000); } catch { /* ignore */ } }
        this.#forgetBrowser(sessionId); s = undefined;
      }
      if (!s) {
        if (this.#b.size >= 4) return this.#err(req, "SESSION_LIMIT", "Close a browser session first");
        s = this.#initBrowser(req, trustMode);
      } else if (s.mode === "live") {
        s.pinnedTab = Boolean(req.url);
        if (req.cdpPort !== undefined) s.cdpPort = req.cdpPort;
      }
    }
    if (!s) return this.#err(req, "SESSION_NOT_FOUND", "Open a browser session first");

    const yieldedToUserMs = await this.#softYieldForUser(s, sig);
    const finalize = (res: ComputerUseResult, extra?: { url?: string; title?: string; liveStatus?: ComputerLiveStatus }): ComputerUseResult => ({
      ...res,
      ...defined({
        userActivity: this.#takeUserActivity(s!), yieldedToUserMs: yieldedToUserMs > 0 ? yieldedToUserMs : undefined,
        sessionReset: wasReset || res.sessionReset ? true : undefined,
        url: extra?.url ?? res.url, title: extra?.title ?? res.title, liveStatus: extra?.liveStatus ?? res.liveStatus,
      }),
    });

    const bArgs = this.#bArgs(sessionId);
    const runCli = (cmd: string[], opts?: { input?: string; timeoutMs?: number; signal?: AbortSignal; envOverride?: Record<string, string> }) =>
      this.#call(req, [...bArgs, ...cmd], active, opts?.signal ?? sig, opts?.input, opts?.timeoutMs ?? 30_000, opts?.envOverride);
    const actionCtx = {
      rootDir: this.rootDir, guard: this.#guard, trustMode, signal: sig, runCli,
      parseNative: (v: unknown) => this.#native(req, v), ok: (d: unknown) => this.#ok(req, d), err: (c: string, m: string) => this.#err(req, c, m),
      probeLive: (cdpPort?: number) => this.#probeLive(trustMode, cdpPort, sig),
    };
    const waitForNavSettle = async (ms: number) => { await runCli(["wait", "--load", "domcontentloaded"], { timeoutMs: ms, envOverride: { AGENT_BROWSER_DEFAULT_TIMEOUT: String(ms) } }); };
    let blockedBySnap: ComputerUseResult | undefined;
    const takeSnap = async (mode: BrowserSnapshotMode | undefined, ms: number) => {
      const r = await runNativeBrowserStep({ action: "snapshot", ...defined({ mode }) }, { world: s!.world, signal: sig, active, refs: s!.refs, runCli }, ms);
      if (!r.success) return { failure: this.#err(req, r.error!.code, r.error!.message) };
      const chk = await this.#verifyActiveUrl(req, s!, trustMode, extractUrlFromData(r.data), active, sig, true);
      if (chk.blocked) { blockedBySnap = chk.blocked; return { failure: chk.blocked }; }
      return { data: r.data };
    };
    const staleRefReply = async (secrets: readonly string[], msg: string): Promise<ComputerUseResult> => {
      s!.refs.clear();
      const snap = await takeSnap("snapshotMode" in req ? req.snapshotMode : undefined, 10_000).catch(() => ({}));
      if (blockedBySnap) return finalize(blockedBySnap);
      const fresh = !("failure" in snap && snap.failure) && "data" in snap ? snap.data : undefined;
      if (fresh) {
        s!.refs = extractBrowserRefMeta(fresh);
        return finalize({ ...this.#err(req, "REF_STALE", msg), data: { ...(asRecord(cleanSnapshot(fresh, secrets)) ?? {}), refStale: true } }, defined({ url: cleanMeta(extractUrlFromData(fresh), 4096) }));
      }
      return finalize({ ...this.#err(req, "REF_STALE", msg), observationRequired: true });
    };

    if (action === "screenshot") return finalize(await executeBrowserScreenshot(req, s, actionCtx));
    if (action === "batch") {
      const seqAtStart = s.userInputSeq;
      let navDirty = false;
      const res = await executeBrowserBatch({
        request: req, sessionRefs: s.refs, platform: this.#plat, signal: sig, active, waitForNavSettle,
        hasUserInterrupted: () => s!.userInputSeq !== seqAtStart,
        onWaitAbortSignal: () => { const ac = new AbortController(), wake = () => ac.abort(); s!.userInputWaiters.add(wake); return { signal: ac.signal, cleanup: () => { s!.userInputWaiters.delete(wake); } }; },
        runStep: async (step, ms, budget, stepSig) => {
          if (navDirty && (step.action === "snapshot" || step.action === "get-text" || step.action === "read_all" || step.action === "get-url")) {
            const chk = await this.#verifyActiveUrl(req, s!, trustMode, undefined, active, sig, true);
            if (chk.blocked) return { success: false, error: chk.blocked.error! };
            navDirty = false;
          }
          const out = await runNativeBrowserStep(step, { world: s!.world, signal: sig, active, refs: s!.refs, runCli }, ms, budget, stepSig);
          if (out.success && (step.action === "click" || step.action === "press" || step.action === "back" || step.action === "forward")) navDirty = true;
          if (out.success && (step.action === "snapshot" || step.action === "get-url")) {
            const u = extractUrlFromData(out.data);
            if (u) {
              const chk = await this.#verifyActiveUrl(req, s!, trustMode, u, active, sig, true);
              if (chk.blocked) return { success: false, error: chk.blocked.error! };
              navDirty = false;
            }
          }
          return out;
        },
        takeFreshSnapshot: takeSnap, onLifecycle: (lc) => this.#checkRestart(s!, "batch", lc, sig),
      });
      this.#pv.changed({ tool: "browser", sessionId });
      if (blockedBySnap) return finalize(blockedBySnap);
      if (res.ok) {
        const chk = await this.#verifyActiveUrl(req, s, trustMode, extractUrlFromData(res.data), active, sig, true);
        return finalize(chk.blocked ?? res, chk.blocked ? undefined : chk);
      }
      return finalize(res);
    }

    const inputSecrets = action === "fill" || action === "type" || action === "set-value" ? collectInputSecrets([req.text]) : [];
    const ref = "ref" in req ? req.ref : "rootRef" in req ? req.rootRef : undefined;
    if (ref !== undefined && !s.refs.has(normalizeBrowserRef(ref))) {
      return staleRefReply(inputSecrets, "Target ref is stale or not in the current snapshot. Review the fresh snapshot and retry.");
    }
    let uploadPaths: string[] | undefined;
    if (action === "upload") {
      const checked = validateUploadFiles(req.files, this.#p("downloads"), this.#opts.allowedUploadDirs);
      if (!checked.ok) return finalize(this.#err(req, checked.code, checked.message));
      uploadPaths = checked.paths;
    }

    const deadlineAt = Date.now() + computerUseEnvDeadlineMs(req);
    const singleText = action === "fill" || action === "type" || action === "set-value";
    if (action !== "get-url" && action !== "get-text" && action !== "read_all" && !(action === "tabs" && req.op === "list")) s.refs.clear();

    let mainData: unknown, mainUrl: string | undefined, mainTitle: string | undefined;
    if (action === "open") {
      const opened = await executeBrowserOpen(req, s, actionCtx);
      if (opened.failure) { if (!s.launchedOnce) this.#forgetBrowser(sessionId); return finalize(opened.failure); }
      s.previewReady = true;
      mainData = opened.data; mainUrl = opened.url; mainTitle = opened.title;
    } else if (action === "tabs") {
      const tRes = await executeBrowserTabs(req, s, actionCtx);
      if (tRes.failure) return finalize(tRes.failure);
      mainData = tRes.data; mainUrl = tRes.url; mainTitle = tRes.title;
    } else if (action === "click_xy") {
      const btn = req.button ?? "left";
      const raw = await runCli(["batch", "--omit-command", "--bail"], { input: JSON.stringify([["mouse", "move", String(req.x), String(req.y)], ["mouse", "down", btn], ["mouse", "up", btn]]) });
      if (Array.isArray(raw)) {
        const bad = raw.map(asRecord).find((r) => r?.success !== true);
        if (bad) { const e = extractNativeError(bad); return finalize(this.#err(req, e.code, e.message)); }
        mainData = { actionAccepted: true, x: req.x, y: req.y, button: btn };
      } else {
        const r = this.#native(req, raw);
        if (r.failure) return finalize(r.failure);
        mainData = r.data ?? { actionAccepted: true };
      }
    } else if (action === "upload") {
      const r = this.#native(req, await runCli(["upload", atRef(req.ref), "--", ...uploadPaths!]));
      if (r.failure) {
        if (isStaleRefError(r.failure.error?.code ?? "", r.failure.error?.message ?? "")) return staleRefReply([], r.failure.error?.message ?? "Upload target ref is stale.");
        return finalize(r.failure);
      }
      mainData = r.data ?? { actionAccepted: true, uploaded: uploadPaths!.length };
    } else {
      const { tool: _t, executionMode: _m, sessionId: _s, returnSnapshot: _rs, snapshotMode: _sm, ...step } = req as Record<string, unknown>;
      const stepRes = await runNativeBrowserStep(step as BrowserBatchStep, { world: s.world, signal: sig, active, refs: s.refs, runCli }, 30_000);
      if (!stepRes.success) {
        const err = stepRes.error ?? { code: "NATIVE_OPERATION_FAILED", message: "Operation failed" };
        if (ref !== undefined && isStaleRefError(err.code, err.message)) return staleRefReply(inputSecrets, scrubSecretsInString(err.message, inputSecrets));
        return finalize(this.#err(req, err.code, scrubSecretsInString(err.message, inputSecrets)));
      }
      mainData = stepRes.data; mainUrl = extractUrlFromData(mainData);
    }

    const reset = await this.#checkRestart(s, action, asRecord(asRecord(mainData)?.lifecycle), sig);
    if (action === "open" || asRecord(asRecord(mainData)?.lifecycle)?.launched === true) s.launchedOnce = true;
    if (action === "snapshot") s.refs = extractBrowserRefMeta(mainData);
    this.#pv.changed({ tool: "browser", sessionId });

    if (!(action === "tabs" && req.op === "list")) {
      const preSnapChk = await this.#verifyActiveUrl(req, s, trustMode, mainUrl, active, sig, true);
      if (preSnapChk.blocked) {
        if (action === "open" && s.mode === "live" && !req.url && preSnapChk.blocked.error?.code === "PROTECTED_ORIGIN_BLOCKED") {
          s.refs.clear();
          if (mainUrl) s.lastUrl = mainUrl;
          return finalize({
            ...this.#ok(req, {
              attached: true, mode: s.mode, profile: s.profile, activeTabProtected: true, observationRequired: true,
              message: "Attached to live browser, but the currently active tab is a protected Kulo origin and cannot be read. Use tabs(op='list') to inspect other tabs or open(url=...) to navigate.",
            }),
            observationRequired: true,
          });
        }
        return finalize(preSnapChk.blocked);
      }
      mainUrl = preSnapChk.url ?? mainUrl; mainTitle = mainTitle ?? preSnapChk.title;
    }

    const wantsAuto = browserRequestWantsAutoSnapshot(req);
    const rawMain = action === "snapshot" || action === "read_all"
      ? compactBrowserSnapshotData(mainData, { stripLifecycle: action === "read_all" }) : scrubSecretsDeep(mainData, inputSecrets);
    const base = singleText ? { actionAccepted: true, ...defined({ observationRequired: wantsAuto ? undefined : true, sessionReset: reset }) }
      : reset && asRecord(rawMain) ? { ...asRecord(rawMain)!, sessionReset: reset } : rawMain;
    let payload: unknown = action === "open" && asRecord(base) ? { ...asRecord(base)!, mode: s.mode, profile: s.profile } : base;

    if (wantsAuto && !(reset && action !== "open")) {
      const snapPayload = await runSecondaryAutoSnapshot({
        request: req, mainData: payload, deadlineAt, active, signal: sig, waitForNavSettle, runSnapshot: takeSnap, onRefs: (refs) => { s!.refs = refs; },
      });
      if (blockedBySnap) return finalize(blockedBySnap);
      const postUrl = extractUrlFromData(snapPayload);
      if (postUrl) {
        const postChk = await this.#verifyActiveUrl(req, s, trustMode, postUrl, active, sig, true);
        if (postChk.blocked) return finalize(postChk.blocked);
        mainUrl = postChk.url ?? mainUrl;
      }
      payload = snapPayload;
    }

    const pRec = asRecord(payload);
    return finalize({
      ...this.#ok(req, payload),
      ...defined({
        observationRequired: pRec?.observationRequired === true ? true : undefined,
        snapshotError: typeof pRec?.snapshotError === "string" ? pRec.snapshotError : undefined,
        sessionReset: reset ? true : undefined,
      }),
    }, defined({ url: cleanMeta(mainUrl, 4096), title: mainTitle }));
  }

  async #execDesktop(req: Extract<ComputerUseRequest, { tool: "desktop"; sessionId: string }>, active: () => boolean, sig: AbortSignal): Promise<ComputerUseResult> {
    const { action, sessionId } = req;
    if (action === "close") { this.#pv.close({ tool: "desktop", sessionId }); this.#dropDesktop(sessionId); return this.#ok(req, { closed: true }); }
    const deny = (code: string, message: string) => { this.#pv.clearDesktop(sessionId, "unavailable"); this.#dropDesktop(sessionId); return this.#err(req, code, message); };
    const sandboxed = this.#mode(req) !== "trusted";
    const checkApp = (app: unknown) => {
      if (!sandboxed) return;
      if (desktopReadOnlyReason(app)) return deny("DESKTOP_ACCESS_DENIED", "未能确认可访问的目标应用。");
      if (this.#plat === "darwin" && typeof app === "string" && isBlockedMacosDesktopApp(app)) {
        return deny("REQUIRES_TRUSTED_MODE", "Messages and Mail desktop automation requires trusted execution mode (or use kulo_connection_use).");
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
      const snapshot = asRecord(native.data);
      const observed = typeof snapshot?.app === "string" && snapshot.app.trim().toLowerCase() !== "frontmost" ? snapshot.app : undefined;
      const denied = checkApp(observed);
      if (denied) return denied;
      const readOnlyReason = sandboxed ? undefined : desktopReadOnlyReason(observed) ?? desktopReadOnlyReason(req.app);
      const id = asRecord(snapshot?.window)?.id;
      const windowId = typeof id === "string" && id.length > 0 && id.length <= 256 && !/[\x00-\x1f]/.test(id) ? id : undefined;
      this.#d.set(sessionId, { app: req.app, ...defined({ windowId, readOnlyReason }), refs: readOnlyReason ? new Set<string>() : desktopRefs(snapshot) });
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
      if (!ok) throw new Error("Managed browser sessions could not be closed");
    });
  }
  async close(): Promise<void> { this.#closed = true; await this.suspend(); }
}
