import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { CLOUD_P2P_SYNTHETIC_ORIGIN, type MobileConnectionCandidate } from "@kulo/protocol";
import { DeviceConnectionError } from "./device-helpers.js";
import { buildAugmentedHostPath } from "./host-path.js";

export interface MobileConnectorP2pStatus {
  enabled: boolean;
  state: string;
  roomConnected?: boolean;
  pairingConnected?: boolean;
  activeSessions?: number;
  staleClusterEpoch?: boolean;
  error?: string;
}

export interface MobileConnectorCloudP2pConfig {
  enabled: boolean;
  signalOrigin: string;
  roomId?: string;
  hubSignalToken?: string;
  clusterEpoch?: number;
  roomPrivateKey?: string;
  hubProof?: string;
  pairingSession?: { sessionId: string; hubPairingToken: string; expiresAt: number };
}

export interface MobileConnectorStatus {
  hubId: string;
  spkiSHA256: string;
  boundPort?: number;
  candidates: MobileConnectionCandidate[];
  tailscale: { mode: "system" | "embedded" | "unavailable"; state: string; loginAvailable: boolean };
  p2p?: MobileConnectorP2pStatus;
}

export interface MobileConnectorOptions {
  binaryPath?: string;
  listen?: string;
  /** An explicit verified system-node list; omission discovers the local CLI. */
  systemTailscaleOrigins?: string[];
  enableTailscale?: boolean;
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

function unavailable(code: string): DeviceConnectionError {
  return new DeviceConnectionError("手机安全连接暂不可用，请检查连接器后重试。", 503, code);
}

function listenerPort(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535 ? value : undefined;
}

function portFromListenAddress(listen: string): number | undefined {
  return listenerPort(Number(/:(\d+)$/.exec(listen)?.[1]));
}

function pickListenerPort(): Promise<number | undefined> {
  return new Promise<number | undefined>((resolve, reject) => {
    const probe = net.createServer((socket) => socket.destroy());
    probe.once("error", reject);
    probe.listen(0, "0.0.0.0", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? listenerPort(address.port) : undefined;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  }).catch(() => undefined); // The Go process can still allocate its own port when the Hub cannot bind.
}

function tailnetIp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,3})\.(?:\d{1,3})$/.test(value)) {
    return value.split(".").every((part) => Number(part) <= 255);
  }
  return /^fd7a:115c:a1e0:[\da-f:]+$/i.test(value);
}

/** Read the existing daemon; this never runs up/login or modifies its preferences. */
export async function discoverSystemTailscale(): Promise<{ known: boolean; origins: string[] }> {
  const commands = process.platform === "darwin"
    ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"]
    : process.platform === "win32"
      ? [path.win32.join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe"), "tailscale.exe", "tailscale"]
      : ["tailscale"];
  for (const command of commands) {
    const result = await new Promise<string | undefined>((resolve) => {
      execFile(command, ["status", "--json"], { timeout: 3_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, PATH: buildAugmentedHostPath() } },
        (error, stdout) => resolve(error ? undefined : stdout));
    });
    if (!result) continue;
    let status: { BackendState?: unknown; TailscaleIPs?: unknown };
    try { status = JSON.parse(result); } catch { continue; }
    if (typeof status.BackendState !== "string") continue;
    if (status.BackendState !== "Running") return { known: true, origins: [] };
    if (!Array.isArray(status.TailscaleIPs)) continue;
    const ips = status.TailscaleIPs.filter(tailnetIp);
    if (ips.length) return { known: true, origins: ips.map((ip) => `https://${ip.includes(":") ? `[${ip}]` : ip}`) };
  }
  return { known: false, origins: [] };
}

/** Owns only the bundled process and its private IPC, never the system daemon. */
export class MobileConnector {
  readonly token = randomBytes(32).toString("base64url");
  readonly #pending = new Map<string, Pending>();
  readonly #options: MobileConnectorOptions;
  readonly #stateDir: string;
  readonly #listenerFile: string;
  readonly #hubId: string;
  readonly #upstream: () => Promise<string>;
  readonly #onUnexpectedExit?: () => void;
  readonly #onEndpointsChanged?: (status: MobileConnectorStatus) => void;
  #child?: ChildProcessWithoutNullStreams;
  #initializing?: Promise<MobileConnectorStatus>;
  #stopping?: Promise<void>;
  #status?: MobileConnectorStatus;
  #activeListener?: { selectedPort?: number; publishedEndpoints?: string };
  #authURL = "";
  #closed = false;
  #abortingStart = false;
  #generation = 0;
  #sequence = 0;
  #systemOrigins: string[] = [];
  #systemCheckedAt = 0;
  #systemRefresh?: Promise<void>;
  #desiredCloudP2p?: MobileConnectorCloudP2pConfig;

  constructor(input: {
    stateDir: string; hubId: string; upstream: () => Promise<string>; options?: MobileConnectorOptions;
    onUnexpectedExit?: () => void; onEndpointsChanged?: (status: MobileConnectorStatus) => void;
  }) {
    this.#stateDir = path.join(input.stateDir, "mobile-connect");
    this.#listenerFile = path.join(this.#stateDir, "listener.json");
    this.#hubId = input.hubId;
    this.#upstream = input.upstream;
    this.#options = input.options ?? {};
    this.#onUnexpectedExit = input.onUnexpectedExit;
    this.#onEndpointsChanged = input.onEndpointsChanged;
  }

  get localListenPort(): number | undefined {
    if (this.#status?.boundPort !== undefined) return this.#status.boundPort;
    const listen = this.#options.listen;
    const port = listen === undefined ? this.#readListenerPort() : portFromListenAddress(listen);
    return port ?? this.#lanCandidatePort();
  }

  /** Relay streams can use only an address belonging to the currently running child. */
  get activeListenPort(): number | undefined {
    if (!this.#activeListener || !this.#child || this.#child.exitCode !== null || this.#child.signalCode) return undefined;
    return this.#status?.boundPort ?? this.#activeListener.selectedPort ?? this.#lanCandidatePort();
  }

  /** Registration must also work on LAN-only Hubs without starting a TLS listener. */
  get activeStatus(): MobileConnectorStatus | undefined {
    return this.#activeListener && this.#status ? structuredClone(this.#status) : undefined;
  }

  routeForOrigin(origin: string): MobileConnectionCandidate["route"] | undefined {
    if (origin === CLOUD_P2P_SYNTHETIC_ORIGIN) return "p2p";
    return this.#status?.candidates.find(candidate => candidate.origin === origin)?.route;
  }

  get desiredCloudP2pConfig(): MobileConnectorCloudP2pConfig | undefined {
    return this.#desiredCloudP2p ? structuredClone(this.#desiredCloudP2p) : undefined;
  }

  async configureCloudP2P(config: MobileConnectorCloudP2pConfig): Promise<MobileConnectorStatus | undefined> {
    this.#desiredCloudP2p = structuredClone(config);
    if (this.#closed || this.#stopping || !this.#child || !this.#status) return undefined;
    const generation = this.#generation;
    await this.#requestStatus(generation, "configureCloudP2P", this.#desiredCloudP2p);
    this.#checkGeneration(generation);
    return this.#status ? structuredClone(this.#status) : undefined;
  }

  async status(): Promise<MobileConnectorStatus> {
    const generation = this.#generation;
    await this.ensure();
    await this.#refreshSystemNode(generation);
    await this.#requestStatus(generation, "status");
    this.#checkGeneration(generation);
    if (!this.#status) throw unavailable("connector_invalid_status");
    this.#saveListenerPort(this.activeListenPort);
    return structuredClone(this.#status);
  }

  ensure(): Promise<MobileConnectorStatus> {
    if (this.#closed) return Promise.reject(unavailable("connector_closed"));
    if (this.#initializing) return this.#initializing;
    if (!this.#stopping && this.#child && this.#status) return Promise.resolve(structuredClone(this.#status));
    const starting = this.#start();
    this.#initializing = starting;
    void starting.finally(() => { if (this.#initializing === starting) this.#initializing = undefined; }).catch(() => {});
    return starting;
  }

  async login(): Promise<string> {
    const generation = this.#generation;
    await this.ensure();
    await this.#requestStatus(generation, "beginLogin");
    for (let attempt = 0; attempt < 40; attempt++) {
      this.#checkGeneration(generation);
      if (this.#authURL) return this.#authURL;
      await new Promise((resolve) => setTimeout(resolve, 250));
      await this.#requestStatus(generation, "status");
    }
    throw new DeviceConnectionError("登录链接仍在准备，请重试。", 503, "tailscale_login_pending");
  }

  async stop(): Promise<void> {
    this.#generation++;
    this.#initializing = undefined;
    if (this.#stopping) {
      await this.#stopping;
      return;
    }
    const child = this.#child;
    this.#status = undefined;
    this.#activeListener = undefined;
    this.#authURL = "";
    const stopping = (async () => {
      if (child) {
        try { await this.#rpc("stop", undefined, 2_000); } catch { /* The owned process is killed below if IPC is already gone. */ }
        if (child.exitCode === null) child.kill("SIGTERM");
        if (child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve) => {
          const timeout = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3_000);
          child.once("exit", () => { clearTimeout(timeout); resolve(); });
        });
      }
      this.#failPending(unavailable(this.#closed ? "connector_closed" : "connector_stopped"));
      if (this.#child === child) this.#child = undefined;
    })();
    this.#stopping = stopping;
    try {
      await stopping;
    } finally {
      if (this.#stopping === stopping) this.#stopping = undefined;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.stop();
  }

  #checkGeneration(generation: number): void {
    if (this.#closed || this.#generation !== generation) {
      throw unavailable(this.#closed ? "connector_closed" : "connector_stopped");
    }
  }

  async #start(): Promise<MobileConnectorStatus> {
    const generation = this.#generation;
    if (this.#stopping) await this.#stopping;
    this.#checkGeneration(generation);
    const executable = this.#options.binaryPath ?? process.env.KULO_CONNECTOR_PATH?.trim() ??
      fileURLToPath(new URL(`../native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
    if (!fs.existsSync(executable)) {
      throw new DeviceConnectionError("手机连接器尚未构建，请运行 Kulo-mobile 的阶段 2 构建。", 503, "connector_not_built");
    }
    const upstream = await this.#upstream();
    const systemTailscaleOrigins = this.#options.systemTailscaleOrigins ?? (await discoverSystemTailscale()).origins;
    this.#checkGeneration(generation);
    this.#systemOrigins = systemTailscaleOrigins;
    this.#systemCheckedAt = Date.now();
    const selectedPort = this.#options.listen === undefined ? await this.#prepareListenerPort() : portFromListenAddress(this.#options.listen);
    const listen = this.#options.listen ?? `0.0.0.0:${selectedPort ?? 0}`;
    this.#checkGeneration(generation);
    const child = spawn(executable, ["--stdio"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    // stderr is drained without forwarding raw upstream diagnostics or enrollment URLs.
    child.stderr.resume();
    child.stdin.on("error", () => this.#processEnded(child));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (line.length > 128 * 1024) { child.kill(); return; }
      let message: { id?: string; ok?: boolean; result?: unknown; error?: unknown; event?: string; data?: unknown };
      try { message = JSON.parse(line); } catch { child.kill(); return; }
      if (message.event === "state") {
        if (this.#child === child && this.#generation === generation) this.#acceptStatus(message.data);
        return;
      }
      if (!message.id) return;
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(unavailable("connector_request_failed"));
    });
    child.once("error", () => this.#processEnded(child));
    child.once("exit", () => { lines.close(); this.#processEnded(child); });
    try {
      await this.#requestStatus(generation, "start", { upstream, hubId: this.#hubId, stateDir: this.#stateDir,
        connectorToken: this.token, listen, systemTailscaleOrigins });
      if (this.#options.enableTailscale !== false) {
        await this.#requestStatus(generation, "ensureTailscale");
      }
      if (this.#desiredCloudP2p?.enabled) {
        try { await this.#requestStatus(generation, "configureCloudP2P", this.#desiredCloudP2p); }
        catch (error) {
          if (this.#closed || this.#generation !== generation) throw error;
          // Legacy connector binaries without configureCloudP2P still serve LAN/Tailscale.
        }
      }
      this.#checkGeneration(generation);
      if (!this.#status) throw unavailable("connector_invalid_status");
      this.#saveListenerPort(selectedPort);
      this.#activeListener = { selectedPort };
      this.#publishEndpoints(this.#status);
      return structuredClone(this.#status);
    } catch (error) {
      this.#abortingStart = true;
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        this.#processEnded(child);
      } finally {
        this.#abortingStart = false;
      }
      throw error;
    }
  }

  #processEnded(child: ChildProcessWithoutNullStreams): void {
    if (this.#child !== child) return;
    const interrupted = !this.#closed && !this.#stopping && !this.#abortingStart;
    const unexpected = interrupted && this.#status !== undefined;
    if (interrupted) this.#generation++;
    this.#child = undefined;
    this.#status = undefined;
    this.#activeListener = undefined;
    this.#authURL = "";
    this.#failPending(unavailable(this.#closed ? "connector_closed" : "connector_stopped"));
    if (unexpected) this.#onUnexpectedExit?.();
  }

  #readListenerPort(): number | undefined {
    try {
      const directory = fs.lstatSync(this.#stateDir, { throwIfNoEntry: false });
      if (!directory) return undefined;
      if (!directory.isDirectory()) throw new Error("Invalid listener state");
      const file = fs.lstatSync(this.#listenerFile, { throwIfNoEntry: false });
      if (!file) return undefined;
      if (!file.isFile()) throw new Error("Invalid listener state");
      const port = listenerPort(JSON.parse(fs.readFileSync(this.#listenerFile, "utf8")).port);
      if (port === undefined) throw new Error("Invalid listener state");
      return port;
    } catch { throw unavailable("connector_listener_state_invalid"); }
  }

  async #prepareListenerPort(): Promise<number | undefined> {
    return this.#readListenerPort() ?? pickListenerPort();
  }

  #persistListenerPort(port: number): number {
    const saved = this.#readListenerPort();
    if (saved !== undefined) return saved;
    fs.mkdirSync(this.#stateDir, { mode: 0o700, recursive: true });
    const temporary = `${this.#listenerFile}.${randomBytes(8).toString("hex")}.tmp`;
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ port }));
      // Publish a complete file without replacing a concurrent starter's choice.
      fs.linkSync(temporary, this.#listenerFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = this.#readListenerPort();
      if (existing === undefined) throw error;
      return existing;
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(temporary);
    }
    return port;
  }

  #lanCandidatePort(): number | undefined {
    const candidate = this.#status?.candidates.find((entry) => entry.route === "lan");
    return candidate ? listenerPort(Number(new URL(candidate.origin).port || 443)) : undefined;
  }

  #saveListenerPort(selectedPort?: number): void {
    if (this.#options.listen !== undefined) return;
    const port = this.#status?.boundPort ?? selectedPort ?? this.#lanCandidatePort();
    if (port !== undefined && this.#persistListenerPort(port) !== port) throw unavailable("connector_listener_changed");
  }

  #publishEndpoints(status: MobileConnectorStatus): void {
    if (!this.#activeListener || !this.#onEndpointsChanged) return;
    const candidates = [...new Set(status.candidates.map(({ route, origin }) => `${route} ${origin}`))].sort();
    const endpoints = JSON.stringify([status.boundPort, status.spkiSHA256, candidates]);
    if (this.#activeListener.publishedEndpoints === endpoints) return;
    this.#activeListener.publishedEndpoints = endpoints;
    this.#onEndpointsChanged(structuredClone(status));
  }

  async #refreshSystemNode(generation: number): Promise<void> {
    if (this.#options.enableTailscale === false || this.#options.systemTailscaleOrigins !== undefined) return;
    if (this.#systemRefresh) return this.#systemRefresh;
    if (Date.now() - this.#systemCheckedAt < 15_000) return;
    this.#systemCheckedAt = Date.now();
    const refresh = (async () => {
      const { known, origins } = await discoverSystemTailscale();
      // Only a confirmed stopped/logged-out state clears an already advertised system node.
      if (!known || JSON.stringify(origins) === JSON.stringify(this.#systemOrigins)) return;
      await this.#requestStatus(generation, "ensureTailscale", { systemTailscaleOrigins: origins });
      this.#systemOrigins = origins;
    })();
    this.#systemRefresh = refresh;
    try { await refresh; } finally { if (this.#systemRefresh === refresh) this.#systemRefresh = undefined; }
  }

  #failPending(error: Error): void {
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pending.clear();
  }

  #rpc(op: string, params?: unknown, timeout = 10_000): Promise<unknown> {
    const child = this.#child;
    if (!child || child.exitCode !== null || child.stdin.destroyed) return Promise.reject(unavailable("connector_stopped"));
    return new Promise((resolve, reject) => {
      const id = String(++this.#sequence);
      const timer = setTimeout(() => { this.#pending.delete(id); reject(unavailable("connector_timeout")); }, timeout);
      this.#pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, op, params }) + "\n", (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id); clearTimeout(timer); reject(unavailable("connector_stopped"));
      });
    });
  }

  async #requestStatus(generation: number, op: string, params?: unknown): Promise<void> {
    this.#checkGeneration(generation);
    const status = await this.#rpc(op, params);
    this.#checkGeneration(generation);
    this.#acceptStatus(status);
  }

  #acceptStatus(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const input = value as MobileConnectorStatus & { authURL?: unknown };
    if (input.hubId !== this.#hubId || typeof input.spkiSHA256 !== "string" || !/^[a-f0-9]{64}$/.test(input.spkiSHA256) || !Array.isArray(input.candidates) ||
      input.candidates.length > 32 || !input.tailscale || !["system", "embedded", "unavailable"].includes(input.tailscale.mode) ||
      typeof input.tailscale.state !== "string" || typeof input.tailscale.loginAvailable !== "boolean") return;
    const candidates: MobileConnectionCandidate[] = [];
    for (const candidate of input.candidates) {
      if (!candidate || !["lan", "p2p", "tailscale"].includes(candidate.route) || typeof candidate.origin !== "string") return;
      let origin: URL;
      try { origin = new URL(candidate.origin); } catch { return; }
      if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return;
      candidates.push({ route: candidate.route, origin: origin.origin });
    }
    if (this.#status && this.#status.spkiSHA256 !== input.spkiSHA256) return;
    const boundPort = listenerPort(input.boundPort) ?? this.#status?.boundPort;
    const rawP2p = input.p2p;
    const p2p: MobileConnectorP2pStatus | undefined = rawP2p && typeof rawP2p === "object" &&
      typeof rawP2p.enabled === "boolean" && typeof rawP2p.state === "string"
      ? {
          enabled: rawP2p.enabled,
          state: rawP2p.state,
          ...(typeof rawP2p.roomConnected === "boolean" ? { roomConnected: rawP2p.roomConnected } : {}),
          ...(typeof rawP2p.pairingConnected === "boolean" ? { pairingConnected: rawP2p.pairingConnected } : {}),
          ...(typeof rawP2p.activeSessions === "number" && Number.isInteger(rawP2p.activeSessions) ? { activeSessions: rawP2p.activeSessions } : {}),
          ...(typeof rawP2p.staleClusterEpoch === "boolean" ? { staleClusterEpoch: rawP2p.staleClusterEpoch } : {}),
          ...(typeof rawP2p.error === "string" ? { error: rawP2p.error } : {}),
        }
      : undefined;
    this.#status = { hubId: this.#hubId, spkiSHA256: input.spkiSHA256, candidates, tailscale: { ...input.tailscale },
      ...(boundPort !== undefined && { boundPort }), ...(p2p && { p2p }) };
    this.#authURL = "";
    if (typeof input.authURL === "string") {
      try {
        const url = new URL(input.authURL);
        if (url.protocol === "https:" && !url.username && !url.password &&
          (url.hostname === "tailscale.com" || url.hostname.endsWith(".tailscale.com"))) this.#authURL = url.href;
      } catch { /* Only the fixed official login origin is accepted. */ }
    }
    this.#publishEndpoints(this.#status);
  }
}
