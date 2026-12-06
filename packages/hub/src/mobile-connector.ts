import fs from "node:fs";
import net from "node:net";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { CLOUD_P2P_SYNTHETIC_ORIGIN, type MobileConnectionCandidate } from "@kulo/protocol";
import { cloneJson } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { DeviceConnectionError, isPort } from "./device-helpers.js";
import { buildAugmentedHostPath } from "./host-path.js";

export interface MobileConnectorP2pStatus {
  enabled: boolean; state: string; roomConnected?: boolean; pairingConnected?: boolean;
  activeSessions?: number; staleClusterEpoch?: boolean; error?: string;
}
export interface MobileConnectorCloudP2pConfig {
  enabled: boolean; signalOrigin: string; roomId?: string; hubSignalToken?: string;
  clusterEpoch?: number; roomPrivateKey?: string; hubProof?: string;
  pairingSession?: { sessionId: string; hubPairingToken: string; expiresAt: number };
}
export interface MobileConnectorStatus {
  hubId: string; spkiSHA256: string; boundPort?: number; candidates: MobileConnectionCandidate[];
  tailscale: { mode: "system" | "embedded" | "unavailable"; state: string; loginAvailable: boolean };
  p2p?: MobileConnectorP2pStatus;
}
export interface MobileConnectorOptions {
  binaryPath?: string; listen?: string; systemTailscaleOrigins?: string[]; enableTailscale?: boolean;
}

type Pending = { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> };
const STOPPED = "connector_stopped";
const unavail = (code: string) => new DeviceConnectionError("手机安全连接暂不可用，请检查连接器后重试。", 503, code);
const validPort = (v: unknown) => (isPort(v) ? v : undefined);
const portFromListen = (s: string) => validPort(Number(/:(\d+)$/.exec(s)?.[1]));

const pickPort = () => new Promise<number | undefined>((res, rej) => {
  const srv = net.createServer((s) => s.destroy());
  srv.once("error", rej).listen(0, "0.0.0.0", () => {
    const a = srv.address(), p = a && typeof a === "object" ? validPort(a.port) : undefined;
    srv.close((e) => (e ? rej(e) : res(p)));
  });
}).catch(() => undefined);

const tailnetIp = (v: unknown): v is string => typeof v === "string" && (
  (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,3})\.(?:\d{1,3})$/.test(v) && v.split(".").every((p) => Number(p) <= 255)) ||
  /^fd7a:115c:a1e0:[\da-f:]+$/i.test(v)
);

export async function discoverSystemTailscale(): Promise<{ known: boolean; origins: string[] }> {
  const cmds = process.platform === "darwin" ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"]
    : process.platform === "win32" ? [win32.join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe"), "tailscale.exe", "tailscale"]
      : ["tailscale"];
  for (const cmd of cmds) {
    const out = await new Promise<string | undefined>((r) => {
      execFile(cmd, ["status", "--json"], { timeout: 3_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, PATH: buildAugmentedHostPath() } }, (e, s) => r(e ? undefined : s));
    });
    if (!out) continue;
    let st: { BackendState?: unknown; TailscaleIPs?: unknown };
    try { st = JSON.parse(out); } catch { continue; }
    if (typeof st.BackendState !== "string") continue;
    if (st.BackendState !== "Running") return { known: true, origins: [] };
    const ips = Array.isArray(st.TailscaleIPs) ? st.TailscaleIPs.filter(tailnetIp) : [];
    if (ips.length) return { known: true, origins: ips.map((ip) => `https://${ip.includes(":") ? `[${ip}]` : ip}`) };
  }
  return { known: false, origins: [] };
}

export class MobileConnector {
  readonly token = randomBytes(32).toString("base64url");
  readonly #pending = new Map<string, Pending>();
  readonly #o: MobileConnectorOptions;
  readonly #dir: string;
  readonly #portFile: string;
  readonly #hubId: string;
  readonly #upstream: () => Promise<string>;
  readonly #onExit?: () => void;
  readonly #onChange?: (s: MobileConnectorStatus) => void;
  #child?: ChildProcessWithoutNullStreams;
  #init?: Promise<MobileConnectorStatus>;
  #stopping?: Promise<void>;
  #status?: MobileConnectorStatus;
  #listener?: { port?: number; pub?: string };
  #authURL = ""; #closed = false; #aborting = false; #gen = 0; #seq = 0;
  #sysOrigins: string[] = []; #sysAt = 0; #sysFlight?: Promise<void>;
  #p2p?: MobileConnectorCloudP2pConfig;

  constructor(i: {
    stateDir: string; hubId: string; upstream: () => Promise<string>; options?: MobileConnectorOptions;
    onUnexpectedExit?: () => void; onEndpointsChanged?: (s: MobileConnectorStatus) => void;
  }) {
    this.#dir = join(i.stateDir, "mobile-connect");
    this.#portFile = join(this.#dir, "listener.json");
    this.#hubId = i.hubId; this.#upstream = i.upstream; this.#o = i.options ?? {};
    this.#onExit = i.onUnexpectedExit; this.#onChange = i.onEndpointsChanged;
  }

  get localListenPort() {
    if (this.#status?.boundPort !== undefined) return this.#status.boundPort;
    return (this.#o.listen === undefined ? this.#readPort() : portFromListen(this.#o.listen)) ?? this.#lanPort();
  }
  get activeListenPort() {
    if (!this.#listener || !this.#child || this.#child.exitCode !== null || this.#child.signalCode) return;
    return this.#status?.boundPort ?? this.#listener.port ?? this.#lanPort();
  }
  get activeStatus() { return this.#listener && this.#status ? cloneJson(this.#status) : undefined; }
  get desiredCloudP2pConfig() { return this.#p2p && cloneJson(this.#p2p); }
  routeForOrigin(origin: string) { return origin === CLOUD_P2P_SYNTHETIC_ORIGIN ? "p2p" : this.#status?.candidates.find((c) => c.origin === origin)?.route; }

  async configureCloudP2P(cfg: MobileConnectorCloudP2pConfig) {
    this.#p2p = cloneJson(cfg);
    if (this.#closed || this.#stopping || !this.#child || !this.#status) return;
    const gen = this.#gen;
    await this.#req(gen, "configureCloudP2P", this.#p2p);
    this.#check(gen);
    return this.#status && cloneJson(this.#status);
  }

  async status(): Promise<MobileConnectorStatus> {
    const gen = this.#gen;
    await this.ensure();
    await this.#refreshSys(gen);
    await this.#req(gen, "status");
    this.#check(gen);
    if (!this.#status) throw unavail("connector_invalid_status");
    this.#savePort(this.activeListenPort);
    return cloneJson(this.#status);
  }

  ensure(): Promise<MobileConnectorStatus> {
    if (this.#closed) return Promise.reject(unavail("connector_closed"));
    if (this.#init) return this.#init;
    if (!this.#stopping && this.#child && this.#status) return Promise.resolve(cloneJson(this.#status));
    const p = this.#start();
    this.#init = p;
    void p.finally(() => { if (this.#init === p) this.#init = undefined; }).catch(() => {});
    return p;
  }

  async login(): Promise<string> {
    const gen = this.#gen;
    await this.ensure();
    await this.#req(gen, "beginLogin");
    for (let i = 0; i < 40; i++) {
      this.#check(gen);
      if (this.#authURL) return this.#authURL;
      await new Promise((r) => setTimeout(r, 250));
      await this.#req(gen, "status");
    }
    throw new DeviceConnectionError("登录链接仍在准备，请重试。", 503, "tailscale_login_pending");
  }

  #clear() { this.#status = undefined; this.#listener = undefined; this.#authURL = ""; }
  #stopErr() { return unavail(this.#closed ? "connector_closed" : STOPPED); }
  #check(gen: number) { if (this.#closed || this.#gen !== gen) throw this.#stopErr(); }

  async stop() {
    this.#gen++; this.#init = undefined;
    if (this.#stopping) { await this.#stopping; return; }
    const ch = this.#child;
    this.#clear();
    const p = (async () => {
      if (ch) {
        try { await this.#rpc("stop", undefined, 2_000); } catch { /* kill below */ }
        if (ch.exitCode === null) ch.kill("SIGTERM");
        if (ch.exitCode === null && ch.signalCode === null) {
          await new Promise<void>((r) => { const t = setTimeout(() => { ch.kill("SIGKILL"); r(); }, 3_000); ch.once("exit", () => { clearTimeout(t); r(); }); });
        }
      }
      this.#failAll(this.#stopErr());
      if (this.#child === ch) this.#child = undefined;
    })();
    this.#stopping = p;
    try { await p; } finally { if (this.#stopping === p) this.#stopping = undefined; }
  }

  async close() { this.#closed = true; await this.stop(); }

  async #start(): Promise<MobileConnectorStatus> {
    const gen = this.#gen;
    if (this.#stopping) await this.#stopping;
    this.#check(gen);
    const exe = this.#o.binaryPath ?? process.env.KULO_CONNECTOR_PATH?.trim() ??
      fileURLToPath(new URL(`../native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
    if (!fs.existsSync(exe)) throw new DeviceConnectionError("手机连接器尚未构建，请运行 Kulo-mobile 的阶段 2 构建。", 503, "connector_not_built");
    const upstream = await this.#upstream();
    const systemTailscaleOrigins = this.#o.systemTailscaleOrigins ?? (await discoverSystemTailscale()).origins;
    this.#check(gen);
    this.#sysOrigins = systemTailscaleOrigins; this.#sysAt = Date.now();
    const port = this.#o.listen === undefined ? (this.#readPort() ?? await pickPort()) : portFromListen(this.#o.listen);
    const listen = this.#o.listen ?? `0.0.0.0:${port ?? 0}`;
    this.#check(gen);

    const ch = spawn(exe, ["--stdio"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = ch; ch.stderr.resume();
    ch.stdin.on("error", () => this.#ended(ch));
    const lines = createInterface({ input: ch.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (line.length > 128 * 1024) { ch.kill(); return; }
      let msg: { id?: string; ok?: boolean; result?: unknown; event?: string; data?: unknown };
      try { msg = JSON.parse(line); } catch { ch.kill(); return; }
      if (msg.event === "state") { if (this.#child === ch && this.#gen === gen) this.#accept(msg.data); return; }
      const p = msg.id ? this.#pending.get(msg.id) : undefined;
      if (!p) return;
      this.#pending.delete(msg.id!); clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result); else p.reject(unavail("connector_request_failed"));
    });
    ch.once("error", () => this.#ended(ch)).once("exit", () => { lines.close(); this.#ended(ch); });
    try {
      await this.#req(gen, "start", { upstream, hubId: this.#hubId, stateDir: this.#dir, connectorToken: this.token, listen, systemTailscaleOrigins });
      if (this.#o.enableTailscale !== false) await this.#req(gen, "ensureTailscale");
      if (this.#p2p?.enabled) {
        try { await this.#req(gen, "configureCloudP2P", this.#p2p); }
        catch (e) { if (this.#closed || this.#gen !== gen) throw e; }
      }
      this.#check(gen);
      if (!this.#status) throw unavail("connector_invalid_status");
      this.#savePort(port); this.#listener = { port }; this.#publish(this.#status);
      return cloneJson(this.#status);
    } catch (e) {
      this.#aborting = true;
      try { if (ch.exitCode === null && ch.signalCode === null) ch.kill(); this.#ended(ch); } finally { this.#aborting = false; }
      throw e;
    }
  }

  #ended(ch: ChildProcessWithoutNullStreams) {
    if (this.#child !== ch) return;
    const inter = !this.#closed && !this.#stopping && !this.#aborting, unexp = inter && this.#status !== undefined;
    if (inter) this.#gen++;
    this.#child = undefined; this.#clear(); this.#failAll(this.#stopErr());
    if (unexp) this.#onExit?.();
  }

  #readPort(): number | undefined {
    try {
      const dir = fs.lstatSync(this.#dir, { throwIfNoEntry: false });
      if (!dir) return;
      if (!dir.isDirectory()) throw 0;
      const file = fs.lstatSync(this.#portFile, { throwIfNoEntry: false });
      if (!file) return;
      const p = file.isFile() ? validPort(JSON.parse(fs.readFileSync(this.#portFile, "utf8")).port) : undefined;
      if (p === undefined) throw 0;
      return p;
    } catch { throw unavail("connector_listener_state_invalid"); }
  }

  #persistPort(port: number): number {
    const saved = this.#readPort();
    if (saved !== undefined) return saved;
    fs.mkdirSync(this.#dir, { mode: 0o700, recursive: true });
    const tmp = `${this.#portFile}.${randomBytes(8).toString("hex")}.tmp`, fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ port })); fs.linkSync(tmp, this.#portFile); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const ex = this.#readPort();
      if (ex === undefined) throw e;
      return ex;
    } finally { fs.closeSync(fd); fs.unlinkSync(tmp); }
    return port;
  }

  #lanPort() { const c = this.#status?.candidates.find((e) => e.route === "lan"); return c ? validPort(Number(new URL(c.origin).port || 443)) : undefined; }
  #savePort(selected?: number) {
    if (this.#o.listen !== undefined) return;
    const p = this.#status?.boundPort ?? selected ?? this.#lanPort();
    if (p !== undefined && this.#persistPort(p) !== p) throw unavail("connector_listener_changed");
  }

  #publish(s: MobileConnectorStatus) {
    if (!this.#listener || !this.#onChange) return;
    const key = JSON.stringify([s.boundPort, s.spkiSHA256, [...new Set(s.candidates.map(({ route, origin }) => `${route} ${origin}`))].sort()]);
    if (this.#listener.pub === key) return;
    this.#listener.pub = key; this.#onChange(cloneJson(s));
  }

  async #refreshSys(gen: number) {
    if (this.#o.enableTailscale === false || this.#o.systemTailscaleOrigins !== undefined) return;
    if (this.#sysFlight) return this.#sysFlight;
    if (Date.now() - this.#sysAt < 15_000) return;
    this.#sysAt = Date.now();
    const p = (async () => {
      const { known, origins } = await discoverSystemTailscale();
      if (!known || JSON.stringify(origins) === JSON.stringify(this.#sysOrigins)) return;
      await this.#req(gen, "ensureTailscale", { systemTailscaleOrigins: origins });
      this.#sysOrigins = origins;
    })();
    this.#sysFlight = p;
    try { await p; } finally { if (this.#sysFlight === p) this.#sysFlight = undefined; }
  }

  #failAll(err: Error) { for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(err); } this.#pending.clear(); }

  #rpc(op: string, params?: unknown, timeout = 10_000) {
    const ch = this.#child;
    if (!ch || ch.exitCode !== null || ch.stdin.destroyed) return Promise.reject(unavail(STOPPED));
    return new Promise((resolve, reject) => {
      const id = String(++this.#seq);
      const timer = setTimeout(() => { this.#pending.delete(id); reject(unavail("connector_timeout")); }, timeout);
      this.#pending.set(id, { resolve, reject, timer });
      ch.stdin.write(`${JSON.stringify({ id, op, params })}\n`, (err) => {
        if (err && this.#pending.delete(id)) { clearTimeout(timer); reject(unavail(STOPPED)); }
      });
    });
  }

  async #req(gen: number, op: string, params?: unknown) { this.#check(gen); const s = await this.#rpc(op, params); this.#check(gen); this.#accept(s); }

  #accept(v: unknown) {
    if (!isRecord(v)) return;
    const i = v as unknown as MobileConnectorStatus & { authURL?: unknown };
    if (i.hubId !== this.#hubId || typeof i.spkiSHA256 !== "string" || !/^[a-f0-9]{64}$/.test(i.spkiSHA256) ||
        !Array.isArray(i.candidates) || i.candidates.length > 32 || !i.tailscale ||
        !["system", "embedded", "unavailable"].includes(i.tailscale.mode) ||
        typeof i.tailscale.state !== "string" || typeof i.tailscale.loginAvailable !== "boolean") return;
    const candidates: MobileConnectionCandidate[] = [];
    for (const c of i.candidates) {
      if (!c || !["lan", "p2p", "tailscale"].includes(c.route) || typeof c.origin !== "string") return;
      let u: URL;
      try { u = new URL(c.origin); } catch { return; }
      if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash) return;
      candidates.push({ route: c.route, origin: u.origin });
    }
    if (this.#status && this.#status.spkiSHA256 !== i.spkiSHA256) return;
    const r = i.p2p;
    const p2p: MobileConnectorP2pStatus | undefined = isRecord(r) && typeof r.enabled === "boolean" && typeof r.state === "string"
      ? compact({
          enabled: r.enabled, state: r.state,
          roomConnected: typeof r.roomConnected === "boolean" ? r.roomConnected : undefined,
          pairingConnected: typeof r.pairingConnected === "boolean" ? r.pairingConnected : undefined,
          activeSessions: typeof r.activeSessions === "number" && Number.isInteger(r.activeSessions) ? r.activeSessions : undefined,
          staleClusterEpoch: typeof r.staleClusterEpoch === "boolean" ? r.staleClusterEpoch : undefined,
          error: typeof r.error === "string" ? r.error : undefined,
        }) : undefined;
    this.#status = compact({ hubId: this.#hubId, spkiSHA256: i.spkiSHA256, candidates, tailscale: { ...i.tailscale }, boundPort: validPort(i.boundPort) ?? this.#status?.boundPort, p2p });
    this.#authURL = "";
    if (typeof i.authURL === "string") {
      try {
        const u = new URL(i.authURL);
        if (u.protocol === "https:" && !u.username && !u.password && (u.hostname === "tailscale.com" || u.hostname.endsWith(".tailscale.com"))) this.#authURL = u.href;
      } catch { /* ignore */ }
    }
    this.#publish(this.#status);
  }
}
