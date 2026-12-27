import { execFile } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { HomeAssistantMigrationAdvice } from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { hubFetch, readBoundedResponseBuffer } from "../core/http-client.js";
import { asRecord, compact } from "../core/validation.js";
import { buildAugmentedHostPath, findHostExecutable } from "../host-path.js";
import { parseMediaRange } from "../http/media-routes.js";
import {
  isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6, stripBrackets, unwrapIpv4MappedIpv6,
} from "../net-policy.js";

const MAX_BYTES = 2 * 1024 * 1024;
const CLIP_ID_RE = /^[a-f0-9]{64}$/;
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), ".kulo-homeassistant");
const XIAOMI_TARBALL = "https://github.com/XiaoMi/ha_xiaomi_home/archive/refs/heads/main.tar.gz";
const EXTRA_BINS = [path.join(os.homedir(), ".orbstack/bin")];
const VIRTUAL_IFACE_RE = /^(?:lo|utun|tun|tap|bridge|docker|veth|awdl|llw|anpi|ap|stf|gif|vmnet|vboxnet|tailscale|wg)/i;
const PRE_DISPATCH_CODES = new Set([
  "ha_physical_security_blocked", "ha_dns_rebinding_blocked", "ha_camera_not_authorized",
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH",
]);
const PRE_DISPATCH_STATUSES = new Set([400, 401, 403, 404, 405, 422]);
const lanErr = (status: number, code: string, msg: string) => new KuloHttpError(status, code, msg);
const xiaomiManifest = (root: string) => path.join(root, "custom_components", "xiaomi_home", "manifest.json");

type AudioMime = "audio/mpeg" | "audio/wav";
interface StoredClip {
  id: string; bytes: Buffer; mimeType: AudioMime; expiresAt: number;
  beforeRead?: () => Promise<void>;
}
export type HaCommandRunner = (cmd: string, args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
export interface HaLanRequestOptions {
  method?: "GET" | "POST" | "DELETE"; token?: string; body?: unknown; accept?: string;
  timeoutMs?: number; maxBytes?: number; signal?: AbortSignal;
  beforeDispatch?: () => Promise<void>;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }>;
}

export const isRfc1918Ipv4 = (ip: string): boolean =>
  isPrivateIpv4(ip, { includeLoopback: false, includeCgnat: false, includeLinkLocal: false });

export function isDirectLanRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const clean = unwrapIpv4MappedIpv6(remoteAddress), ver = net.isIP(clean);
  return ver === 4
    ? isPrivateIpv4(clean, { includeLoopback: true, includeCgnat: false, includeLinkLocal: false })
    : ver === 6 && isPrivateIpv6(clean);
}
export const isDirectLanHttpRequest = (req: http.IncomingMessage): boolean =>
  !req.headers.forwarded && !req.headers["x-forwarded-for"] && !req.headers["x-real-ip"] && isDirectLanRemoteAddress(req.socket.remoteAddress);

export function validateLanHaUrl(rawUrl: string): URL {
  const parsed = URL.parse(rawUrl.trim().replace(/\/+$/, ""));
  if (!parsed) throw lanErr(400, "ha_invalid_url", "Home Assistant 地址格式无效，示例：http://127.0.0.1:8123");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw lanErr(400, "ha_invalid_protocol", "Home Assistant 地址必须使用 http 或 https 协议");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw lanErr(400, "ha_invalid_url", "Home Assistant 地址不能包含内嵌凭据或查询参数");
  const host = stripBrackets(parsed.hostname), ver = net.isIP(host);
  const ok = host === "localhost" || /\.(?:local|lan|ts\.net)$/.test(host) || (ver === 4 ? isPrivateIpv4(host) : ver === 6 && isPrivateIpv6(host));
  if (!ok) throw lanErr(400, "ha_non_lan_url_blocked", "Home Assistant 仅允许连接本机、局域网（RFC1918 / .local）或 Tailscale 私有地址。");
  return parsed;
}
export async function resolveAndVerifyLanHost(
  hostname: string, customLookup?: (host: string) => Promise<{ address: string; family: number }>,
): Promise<{ address: string; family: number }> {
  const clean = stripBrackets(hostname), ver = net.isIP(clean);
  if (ver === 4 || ver === 6) {
    if (!isPrivateIpAddress(clean)) throw lanErr(403, "ha_dns_rebinding_blocked", "目标 IP 不属于私有局域网范围。");
    return { address: clean, family: ver };
  }
  const resolved = customLookup ? await customLookup(clean) : await dns.promises.lookup(clean, { verbatim: true });
  if (!isPrivateIpAddress(resolved.address)) throw lanErr(403, "ha_dns_rebinding_blocked", `DNS 安全拦截：域名「${clean}」解析到了公网地址。`);
  return resolved;
}

export async function directLanRequestRaw(
  baseUrl: URL, reqPath: string, opts: HaLanRequestOptions = {},
): Promise<{ status: number; buffer: Buffer }> {
  await resolveAndVerifyLanHost(baseUrl.hostname, opts.dnsLookup);
  if (opts.beforeDispatch) await opts.beforeDispatch();
  const url = `${baseUrl.origin}${baseUrl.pathname.replace(/\/$/, "")}${reqPath}`;
  const res = await hubFetch(url, {
    method: opts.method ?? "GET",
    headers: compact({ accept: opts.accept ?? "application/json", authorization: opts.token ? `Bearer ${opts.token}` : undefined }),
    json: opts.body, redirect: "manual", bypassProxyForPrivate: true, timeoutMs: opts.timeoutMs ?? 10_000, signal: opts.signal,
    policy: { allowHttp: true, requirePrivateNetwork: true, blockCloudMetadata: true, dnsCheck: !opts.dnsLookup },
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw lanErr(502, "ha_redirect_blocked", "Home Assistant 接口禁止重定向以防止跨网段跳转。");
  }
  return { status: res.status, buffer: await readBoundedResponseBuffer(res, opts.maxBytes ?? MAX_BYTES) };
}

export function isHomeAssistantPreDispatchError(error: unknown): boolean {
  const obj = asRecord(error);
  if (!obj) return false;
  if (typeof obj.preDispatch === "boolean") return obj.preDispatch;
  const code = typeof obj.code === "string" ? obj.code : asRecord(obj.cause)?.code;
  return (typeof code === "string" && PRE_DISPATCH_CODES.has(code))
    || (typeof obj.status === "number" && PRE_DISPATCH_STATUSES.has(obj.status));
}

export function selectPhysicalLanIpv4(
  haBaseUrl?: string, interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | undefined {
  const host = haBaseUrl ? stripBrackets(URL.parse(haBaseUrl)?.hostname ?? "") : "";
  const target = net.isIP(host) === 4 && isRfc1918Ipv4(host) ? host.split(".") : undefined;
  const candidates: Array<{ iface: string; address: string; score: number }> = [];
  for (const [iface, list] of Object.entries(interfaces)) {
    if (!list || VIRTUAL_IFACE_RE.test(iface)) continue;
    for (const e of list) {
      if (e.internal || e.family !== "IPv4" || !isRfc1918Ipv4(e.address)) continue;
      let score = /^(?:en0|eth0|wl)/i.test(iface) ? 10 : 0;
      const oct = target ? e.address.split(".") : undefined;
      if (oct && target && oct[0] === target[0] && oct[1] === target[1]) score += oct[2] === target[2] ? 100 : 50;
      candidates.push({ iface, address: e.address, score });
    }
  }
  return candidates.sort((a, b) => b.score - a.score || a.iface.localeCompare(b.iface))[0]?.address;
}

export class HaLanAudioRelay {
  readonly #clips = new Map<string, StoredClip>();
  readonly #now: () => number;
  readonly #ttlMs: number;
  constructor(options: { now?: () => number; ttlMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? 60_000;
  }
  #prune() {
    const now = this.#now();
    for (const [id, c] of this.#clips) if (c.expiresAt <= now) this.#clips.delete(id);
  }
  store(bytes: Buffer, mimeType: AudioMime, beforeRead?: () => Promise<void>): string {
    if (!Buffer.isBuffer(bytes) || !bytes.byteLength || bytes.byteLength > MAX_BYTES) throw new Error("播报音频大小超出限制。");
    this.#prune();
    while (this.#clips.size >= 8) this.#clips.delete(this.#clips.keys().next().value!);
    const id = crypto.randomBytes(32).toString("hex");
    this.#clips.set(id, { id, bytes, mimeType, beforeRead, expiresAt: this.#now() + this.#ttlMs });
    return id;
  }
  get(clipId: string): StoredClip | undefined {
    if (!CLIP_ID_RE.test(clipId)) return undefined;
    this.#prune();
    return this.#clips.get(clipId);
  }
  async handleRequest(req: http.IncomingMessage, res: http.ServerResponse, clipId: string): Promise<void> {
    const endErr = (code: number, hdrs: Record<string, string> = {}) =>
      void res.writeHead(code, { "cache-control": "no-store", ...hdrs }).end();
    if (req.method !== "GET" && req.method !== "HEAD") return endErr(405);
    if (!isDirectLanHttpRequest(req)) return endErr(403);
    const clip = this.get(clipId);
    if (!clip) return endErr(404);
    if (clip.beforeRead) {
      // The speaker may fetch a range or retry after the initial POST.
      try { await clip.beforeRead(); }
      catch {
        this.#clips.delete(clipId);
        return endErr(404);
      }
      if (this.get(clipId) !== clip) return endErr(404);
    }
    const size = clip.bytes.byteLength, base = {
      "content-type": clip.mimeType, "accept-ranges": "bytes", "cache-control": "private, no-store", "x-content-type-options": "nosniff",
    };
    let status = 200, body = clip.bytes;
    const extra: Record<string, string> = {};
    if (typeof req.headers.range === "string") {
      const range = parseMediaRange(req.headers.range, size);
      if (!range) return endErr(416, { ...base, "content-range": `bytes */${size}`, "content-length": "0" });
      status = 206;
      body = clip.bytes.subarray(range.start, range.end + 1);
      extra["content-range"] = `bytes ${range.start}-${range.end}/${size}`;
    }
    res.writeHead(status, { ...base, ...extra, "content-length": String(body.byteLength) });
    res.end(req.method === "HEAD" ? undefined : body);
  }
  clear(): void { this.#clips.clear(); }
}

const findBin = (name: string) => findHostExecutable(name, { extraDirs: EXTRA_BINS });
const defaultRunCmd: HaCommandRunner = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, {
    timeout: 60_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    env: { PATH: buildAugmentedHostPath({ extraDirs: EXTRA_BINS }), HOME: os.homedir(), TMPDIR: os.tmpdir() },
  }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? err?.message ?? "") }));
});
const probePort8123 = (): Promise<boolean> => new Promise((resolve) => {
  const done = (ok: boolean) => {
    s.destroy();
    resolve(ok);
  };
  const s = net.createConnection({ host: "127.0.0.1", port: 8123, timeout: 600 }, () => done(true));
  s.on("error", () => resolve(false)).on("timeout", () => done(false));
});

export async function adviseHaMigration(
  configDir: string = DEFAULT_CONFIG_DIR, runCmd: HaCommandRunner = defaultRunCmd,
): Promise<HomeAssistantMigrationAdvice> {
  const orbExe = findBin("orb"), dockerExe = findBin("docker");
  const containerRunning = dockerExe ? (await runCmd(dockerExe, ["ps", "--filter", "name=^/homeassistant$", "--format", "{{.Names}}"])).stdout.includes("homeassistant") : false;
  const port8123Reachable = await probePort8123(), xiaomiHomeInstalled = fs.existsSync(xiaomiManifest(configDir));
  const steps = [
    !orbExe && !dockerExe ? "1. 安装容器引擎 OrbStack（`brew install --cask orbstack`）并启动。"
      : !containerRunning && !port8123Reachable ? "1. 一键拉起本机 Home Assistant（预装 `XiaoMi/ha_xiaomi_home`）。"
      : "1. 本机 Home Assistant 已就绪（http://127.0.0.1:8123）。",
    `2. ${xiaomiHomeInstalled ? "已预装" : "安装"} \`XiaoMi/ha_xiaomi_home\` 并在 http://127.0.0.1:8123 扫码登录米家。`,
    "3. 在 Home Assistant 个人资料 → 安全页生成长期访问令牌并填入 Kulo 设置。",
  ];
  return { dockerAvailable: Boolean(dockerExe), orbStackAvailable: Boolean(orbExe), containerRunning, port8123Reachable, xiaomiHomeInstalled, configDir, steps };
}

async function preinstallXiaomiHome(configDir: string, runCmd: HaCommandRunner): Promise<boolean> {
  if (fs.existsSync(xiaomiManifest(configDir))) return true;
  const curlExe = findBin("curl"), tarExe = findBin("tar");
  if (!curlExe || !tarExe) return false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-ha-xiaomi-")), tarPath = path.join(tmpDir, "xiaomi_home.tar.gz");
  try {
    if (!(await runCmd(curlExe, ["-fsSL", "--max-time", "30", "--max-filesize", "20971520", "-o", tarPath, XIAOMI_TARBALL])).ok) return false;
    const extractDir = path.join(tmpDir, "extracted");
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
    if (!(await runCmd(tarExe, ["-xzf", tarPath, "-C", extractDir])).ok) return false;
    const top = fs.readdirSync(extractDir).find((e) => fs.existsSync(xiaomiManifest(path.join(extractDir, e))));
    if (!top) return false;
    const targetDir = path.dirname(xiaomiManifest(configDir));
    fs.mkdirSync(path.dirname(targetDir), { recursive: true, mode: 0o700 });
    fs.cpSync(path.dirname(xiaomiManifest(path.join(extractDir, top))), targetDir, { recursive: true });
    return fs.existsSync(xiaomiManifest(configDir));
  } catch { return false; }
  finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

export async function deployHaLocalContainer(
  input: { confirmed: boolean; configDir?: string; installXiaomiHome?: boolean }, runCmd: HaCommandRunner = defaultRunCmd,
) {
  const configDir = input.configDir ? path.resolve(input.configDir) : DEFAULT_CONFIG_DIR;
  const advice = await adviseHaMigration(configDir, runCmd);
  if (!input.confirmed) return { requiresConfirmation: true, advice };
  const dockerExe = findBin("docker");
  if (!dockerExe) throw new Error("未检测到 docker / OrbStack CLI，请先安装并启动 OrbStack。");
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const xiaomiHomeInstalled = (advice.xiaomiHomeInstalled ?? false)
    || (input.installXiaomiHome !== false && await preinstallXiaomiHome(configDir, runCmd).catch(() => false));
  if (!advice.containerRunning && !(await runCmd(dockerExe, ["start", "homeassistant"])).ok) {
    const created = await runCmd(dockerExe, [
      "run", "-d", "--name", "homeassistant", "--restart=unless-stopped",
      "-e", `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"}`,
      "-v", `${configDir}:/config`, "-p", "127.0.0.1:8123:8123", "ghcr.io/home-assistant/home-assistant:stable",
    ]);
    if (!created.ok) throw new Error(`启动 Home Assistant 容器失败：${created.stderr.slice(0, 300)}`);
  }
  return { advice: await adviseHaMigration(configDir, runCmd), started: true, xiaomiHomeInstalled, url: "http://127.0.0.1:8123" };
}
