import { randomBytes } from "node:crypto";
import { isValidSpkiSha256, parseDeviceJoinInput, type DevicePeerConfig, type DeviceRoleTransition, type ParsedDeviceJoinInput } from "@kulo/protocol";
import { discoverDevicePeer, DevicePeerInUseError, localPeerProxyToken, normalizePeerHubUrl, waitForPeerReady } from "@kulo/env";
import type { TuiChatOptions } from "./tui-chat.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const bearer = (u: URL): Record<string, string> => (u.searchParams.get("token") ? { authorization: `Bearer ${u.searchParams.get("token")}` } : {});
const fetchLocal = (u: string | URL, ms: number, init: RequestInit = {}) => fetch(u, { ...init, redirect: "error", signal: AbortSignal.timeout(ms) });
export const toClientWsUrl = (origin: string | URL): URL => {
  const ws = new URL("/ws/client", origin);
  ws.protocol = ws.protocol === "https:" ? "wss:" : "ws:";
  return ws;
};

export function cliFlag(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i !== -1) return args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
  return args.find((v) => v.startsWith(`${flag}=`))?.slice(flag.length + 1);
}
function cliSpki(args: readonly string[]): string | undefined {
  const pin = cliFlag(args, "--spki");
  if ((pin !== undefined || args.includes("--spki")) && !isValidSpkiSha256(pin)) throw new Error("--spki 需要 64 位小写十六进制指纹。");
  return pin;
}
function savedHubPin(c: DevicePeerConfig): string | undefined {
  if (c.hubSpkiSHA256 !== undefined) return c.hubSpkiSHA256;
  const p = c.cluster?.hubs.find((h) => h.nodeId === c.cluster?.primaryNodeId);
  if (p?.urls.includes(c.hubUrl) || p?.endpoints?.some((e) => e.origin === c.hubUrl)) return p.spkiSHA256;
}
export function cliJoinInput(args: readonly string[], prev: DevicePeerConfig | null): ParsedDeviceJoinInput {
  const hubUrl = cliFlag(args, "--hub"), inviteToken = cliFlag(args, "--invite");
  if (!hubUrl || !inviteToken) throw new Error("请提供 --hub 和 --invite。");
  const saved = prev?.hubUrl.startsWith("https://") && prev.hubUrl === normalizePeerHubUrl(hubUrl) ? savedHubPin(prev) : undefined;
  const pin = cliSpki(args) ?? saved;
  return pin === undefined ? { hubUrl, inviteToken } : parseDeviceJoinInput(hubUrl, inviteToken, pin);
}

export interface JoinedDeviceProcess { url: string; ready?: Promise<unknown>; close(): Promise<void> }
export interface DeviceLaunchDependencies {
  readConfig(): DevicePeerConfig | null;
  stage(opts: ParsedDeviceJoinInput & { rootDir?: string }): Promise<DevicePeerConfig>;
  activate(cfg: DevicePeerConfig): void;
  findRunning(cfg: DevicePeerConfig, port?: number): Promise<{ url: string } | null>;
  confirmRunning(cfg: DevicePeerConfig): Promise<void>;
  start(cfg: DevicePeerConfig, port?: number): Promise<JoinedDeviceProcess>;
  runTui(opts: TuiChatOptions): Promise<void>;
  openBrowser(url: string): Promise<void>;
  registerShutdown(close: () => Promise<void>): () => void;
  log(msg: string): void;
}

export async function confirmRunningPeer(discover: () => Promise<{ url: URL; status: { ready?: boolean; error?: string } } | undefined>): Promise<void> {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(300)) {
    const cur = await discover();
    if (!cur) throw new Error("无法确认现有设备客户端连接。");
    if (cur.status.error) throw new Error("现有设备客户端尚未连通主机。");
    if (!cur.status.ready) continue;
    const res = await fetchLocal(new URL("/api/topics", cur.url), 5_000, { headers: bearer(cur.url) });
    if (res.ok && Array.isArray((await res.json() as { items?: unknown }).items)) return;
    throw new Error("现有设备客户端未能读取主机对话。");
  }
  throw new Error("现有设备客户端尚未连通主机。");
}

/** Re-prove the local listener after a role switch before sending its management credential. */
export async function joinRunningHub(
  discover: () => Promise<URL | undefined>, input: ParsedDeviceJoinInput & { rootDir?: string },
  confirmInterrupt: (msg: string) => Promise<boolean>,
): Promise<URL> {
  const creds = input.spkiSHA256 === undefined
    ? { input: input.hubUrl, token: input.inviteToken }
    : { input: `${input.hubUrl} ${input.inviteToken} ${input.spkiSHA256}` };
  let force = false;
  const ep = async () => { const url = await discover(); if (!url) throw new Error("原运行实例已关闭，请重试。"); return { url, headers: bearer(url) }; };
  const ask = (code?: string, err?: string) => !force && code === "local_tasks_running" && confirmInterrupt(err ?? "本机有未结束任务。");
  for (;;) {
    const id = randomBytes(16).toString("hex"), src = await ep();
    const res = await fetchLocal(new URL("/api/devices/join", src.url), 10_000, {
      method: "POST", headers: { ...src.headers, "content-type": "application/json", "x-kulo-transition-id": id },
      body: JSON.stringify({ ...creds, rootDir: input.rootDir, force }),
    }).catch(() => undefined);
    if (res && res.status !== 202) {
      const body = await res.json().catch(() => ({})) as { code?: string; error?: string };
      if (await ask(body.code, body.error)) { force = true; continue; }
      throw new Error(body.error ?? `现有主机未能受理接入（HTTP ${res.status}）。`);
    }
    const t0 = Date.now();
    for (; Date.now() - t0 < 120_000; await sleep(300)) {
      const cur = await ep();
      const poll = await fetchLocal(new URL(`/api/devices/role-transition?id=${id}`, cur.url), 4_000, { headers: cur.headers }).catch(() => undefined);
      if (poll?.ok) {
        const st = await poll.json() as DeviceRoleTransition;
        if (st.id === id && st.targetRole === "joined") {
          if (st.status === "ready") return cur.url;
          if (st.status === "failed") { if (await ask(st.code, st.error)) break; throw new Error(st.error ?? "设备接入失败。"); }
        }
      }
      if (poll?.status === 401 || poll?.status === 403) throw new Error("本机授权已改变，请重开 Kulo。");
      if (poll?.status === 404 && Date.now() - t0 > 5_000) throw new Error("未找到此次接入。");
    }
    if (Date.now() - t0 >= 120_000) throw new Error("尚未确认接入结果。");
    force = true;
  }
}

const safeDiag = (err: unknown, cfg: DevicePeerConfig) =>
  [cfg.envToken, cfg.clientToken].reduce((m, s) => (s ? m.replaceAll(s, "[已隐藏]") : m), err instanceof Error ? err.message : String(err));

/** Returns before any Hub is opened when this installation belongs to another Hub. */
export async function runJoinedDeviceCommand(cmd: string, args: readonly string[], isTTY: boolean, deps: DeviceLaunchDependencies): Promise<boolean> {
  if (!["dev", "open", "join"].includes(cmd) || (cmd !== "join" && args.includes("--standalone"))) return false;
  const rawPort = cliFlag(args, "--port"), port = rawPort === undefined ? undefined : Number(rawPort);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error("--port 须为 0-65535 整数。");
  let cfg: DevicePeerConfig | null;
  if (cmd === "join") {
    const prev = deps.readConfig(), input = cliJoinInput(args, prev), rootDir = cliFlag(args, "--root");
    if (prev && await deps.findRunning(prev, port)) throw new Error("本机 Kulo 客户端仍在运行，请先退出客户端，再加入主脑。");
    cfg = await deps.stage({ ...input, ...(rootDir ? { rootDir } : {}) });
  } else cfg = deps.readConfig();
  if (!cfg) return false;

  let running: { url: string } | null = null, owned: JoinedDeviceProcess | null = null;
  while (!(running = await deps.findRunning(cfg, port))) {
    try { owned = await deps.start(cfg, port); break; }
    catch (err) { if (!(err instanceof DevicePeerInUseError)) throw err; }
  }
  const url = (running ?? owned)!.url;
  let unreg = () => {}, closing: Promise<void> | undefined;
  const close = () => (closing ??= (async () => { unreg(); await owned?.close(); })());
  if (owned) unreg = deps.registerShutdown(close);

  if (cmd === "join") {
    try { if (running) await deps.confirmRunning(cfg); if (owned?.ready) await waitForPeerReady(owned); deps.activate(cfg); }
    catch (err) { await close(); throw new Error(`设备接入未完成：${safeDiag(err, cfg)}`); }
  }
  deps.log(`Kulo 设备客户端：${cfg.name}\nWeb 控制台：${url}\n主脑：${cfg.hubUrl}`);
  if (owned?.ready) void owned.ready.catch((err: unknown) => deps.log(`主脑连接未就绪：${safeDiag(err, cfg)}`));
  if ((cmd === "open" || cmd === "join") && !args.includes("--no-open")) {
    await deps.openBrowser(url).catch((err: unknown) => deps.log(`无法打开浏览器：${safeDiag(err, cfg)}`));
  }
  if (cmd !== "open" && isTTY && !args.includes("--no-tui")) {
    try { await deps.runTui({ wsUrl: toClientWsUrl(url).toString(), onExit: close }); }
    catch (err) { await close(); throw new Error(`无法连接主脑：${safeDiag(err, cfg)}`); }
  }
  return true;
}

export async function findRunningDevicePeer(
  cfg: DevicePeerConfig, port = cfg.localPort ?? 7788, localToken?: string,
): Promise<{ url: string; authToken?: string; omitLocalToken?: boolean } | null> {
  const verified = async () => {
    const derived = localPeerProxyToken(cfg);
    try {
      const ex = await discoverDevicePeer(cfg, localToken);
      if (!ex) return undefined;
      const t = ex.url.searchParams.get("token") ?? undefined;
      return { url: ex.url.origin, ...(t ? { authToken: t } : {}), ...(localToken && !t ? { omitLocalToken: true } : {}) };
    } catch (err) {
      if (localToken && localToken !== derived) {
        const fb = await discoverDevicePeer(cfg, derived).catch(() => undefined);
        if (fb) return { url: fb.url.origin, authToken: derived, omitLocalToken: true };
      }
      throw err;
    }
  };
  const ex = await verified();
  if (ex) return ex;
  if (port === 0) return null;
  let res: Response;
  try { res = await fetchLocal(`http://127.0.0.1:${port}/_kulo/peer-status`, 1_000); }
  catch (err) {
    const code = (err as { cause?: { code?: string } })?.cause?.code;
    if (code === "ECONNREFUSED" || (err instanceof Error && err.name === "TimeoutError")) return null;
    throw new Error("无法检查本机 Kulo 客户端端口。");
  }
  const st = res.ok ? await res.json().catch(() => null) as { deviceId?: unknown; hubUrl?: unknown } | null : null;
  if (st?.deviceId !== cfg.deviceId || st.hubUrl !== cfg.hubUrl) return null;
  return (await verified()) ?? (() => { throw new Error("无法验证旧版设备客户端，请退出后重试。"); })();
}

/** A saved client credential belongs only to the saved Hub and is never reused for an explicit URL. */
export function resolveChatConnection(
  args: readonly string[], env: { KULO_AUTH_TOKEN?: string }, readConfig: () => DevicePeerConfig | null,
): Pick<TuiChatOptions, "wsUrl" | "authToken" | "spkiSHA256"> {
  const explicitUrl = cliFlag(args, "--url"), explicitToken = cliFlag(args, "--token"), explicitPin = cliSpki(args);
  const cfg = explicitUrl ? null : readConfig();
  const url = cfg ? toClientWsUrl(cfg.hubUrl) : new URL(explicitUrl || "ws://127.0.0.1:7788/ws/client");
  const savedPin = cfg && url.protocol === "wss:" ? savedHubPin(cfg) : undefined;
  if (explicitPin !== undefined && url.protocol !== "wss:") throw new Error("--spki 需要使用 wss:// 主脑地址。");
  if (savedPin !== undefined && explicitPin !== undefined && savedPin !== explicitPin && explicitToken === undefined) {
    throw new Error("指定指纹与已保存的主脑指纹不一致。");
  }
  const spkiSHA256 = explicitPin ?? savedPin;
  return { wsUrl: url.toString(), authToken: explicitToken ?? cfg?.clientToken ?? env.KULO_AUTH_TOKEN, ...(spkiSHA256 && { spkiSHA256 }) };
}
