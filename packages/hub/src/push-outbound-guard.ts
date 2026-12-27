import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpReq, type IncomingMessage } from "node:http";
import { request as httpsReq } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import { checkServerIdentity, type ConnectionOptions } from "node:tls";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { HttpsProxyAgent } from "https-proxy-agent";
import { isCloudMetadataHostOrIp, isFakeIpAddress, isLoopbackHost, isPrivateOrLoopbackHost } from "./net-policy.js";
import type { PushAuthorization } from "./push-ticket-authorization.js";
import { proxyBasicAuth, raceAbort, stripBrackets } from "./push-vault-store.js";

export interface PushOutboundHttpRequest {
  url: string; method: "POST"; headers: Record<string, string>; body: string; timeoutMs?: number; maxResponseBytes?: number;
}
type OutboundFail = { ok: false; code: "invalid_target" | "outbound_blocked" | "transport_error" | "timeout" | "http_error"; status?: number; detail?: string };
export type PushOutboundHttpResult = { ok: true; status: number; bodyText: string } | OutboundFail;
export type PushOutboundRequester = (req: PushOutboundHttpRequest, signal?: AbortSignal, authorize?: PushAuthorization) => Promise<PushOutboundHttpResult>;
export interface PushOutboundGuardOptions {
  getForbiddenSelfPorts: () => ReadonlySet<number>; getSelfIps?: () => ReadonlySet<string>;
  lookup?: (host: string, opts: { all: true; verbatim: true }) => Promise<readonly { address: string; family: number }[]>;
  tlsOptions?: Pick<ConnectionOptions, "ca">; resolveProxy?: (url: URL) => URL | undefined;
}
type CheckedTarget = { ok: true; url: URL; address: string; family: 4 | 6; direct: boolean };

const DEF_TIMEOUT = 10_000, MAX_RES = 65_536;
const OWNED_HDRS = new Set("host connection content-length transfer-encoding expect upgrade proxy-authorization proxy-connection accept-encoding".split(" "));
const fail = (code: OutboundFail["code"], status?: number): OutboundFail => (status === undefined ? { ok: false, code } : { ok: false, code, status });
const netFail = (sig: AbortSignal, err: unknown): OutboundFail =>
  fail((sig.aborted ? sig.reason?.name === "TimeoutError" : err instanceof Error && (err as NodeJS.ErrnoException).code === "ETIMEDOUT") ? "timeout" : "transport_error");

function parseTarget(val: string) {
  if (typeof val !== "string" || /[\\\s\u0000-\u001f\u007f-\u009f]/u.test(val)) return;
  const auth = /^https?:\/\/([^/?#]+)/i.exec(val)?.[1];
  if (!auth || auth.includes("@")) return;
  try { const u = new URL(val); return u.hostname && u.port !== "0" && !u.username && !u.password ? u : undefined; } catch { return; }
}

function addrForms(raw: string): string[] {
  const a = stripBrackets(raw);
  if (isIP(a) === 4) return [a];
  if (a.includes("%") || isIP(a) !== 6) return [];
  const ip = new URL(`http://[${a}]`).hostname.slice(1, -1);
  if (ip === "::1" || !(ip.startsWith("::") || ip.startsWith("64:ff9b:"))) return [ip];
  const [h = "", t = ""] = ip.split("::"), l = h ? h.split(":") : [], r = t ? t.split(":") : [];
  const bytes = Buffer.from([...l, ...Array<string>(8 - l.length - r.length).fill("0"), ...r].map((w) => w.padStart(4, "0")).join(""), "hex");
  const zero = (s: number, e: number) => bytes.subarray(s, e).every((b) => b === 0);
  const low4 = bytes.subarray(12).join("."), nat64 = bytes.readUInt32BE(0) === 0x0064ff9b;
  if ((zero(0, 10) && [0, 0xffff].includes(bytes.readUInt16BE(10))) || (nat64 && zero(4, 12))) return [ip, low4];
  if (nat64 && bytes.readUInt16BE(4) === 1) {
    if (zero(6, 12)) return [ip, low4];
    const rfc4 = [bytes[6], bytes[7], bytes[9], bytes[10]].join(".");
    return bytes.readUInt32BE(12) === 0 ? [ip, rfc4] : [ip, rfc4, low4];
  }
  return [ip];
}

const sysIps = () => new Set(Object.values(networkInterfaces()).flatMap((e) => (e ?? []).map((x) => x.address)));
const normIps = (ips: ReadonlySet<string>) => new Set([...ips].flatMap((ip) => addrForms(ip.split("%", 1)[0]!)));

function checkAddr(addr: string, port: number, pol: { forbiddenSelfPorts: ReadonlySet<number>; selfIps: ReadonlySet<string> }): { ok: true; direct: boolean } | OutboundFail {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return fail("invalid_target");
  const forms = addrForms(addr);
  if (!forms.length || forms.some((ip) => isCloudMetadataHostOrIp(ip) || isFakeIpAddress(ip) ||
      (isIP(ip) === 4 && Number(ip.split(".", 1)[0]) >= 224) || /^ff[\da-f]{2}:/.test(ip))) return fail("outbound_blocked");
  const self = forms.some((ip) => isLoopbackHost(ip) || pol.selfIps.has(ip));
  if (self && pol.forbiddenSelfPorts.has(port)) return fail("outbound_blocked");
  return { ok: true, direct: self || forms.some(isPrivateOrLoopbackHost) };
}

export const evaluatePushOutboundAddress = (addr: string, port: number, pol: { forbiddenSelfPorts: ReadonlySet<number>; selfIps: ReadonlySet<string> }) =>
  checkAddr(addr, port, { ...pol, selfIps: normIps(pol.selfIps) });

export async function validatePushOutboundTarget(
  val: string, opts: PushOutboundGuardOptions, sig = AbortSignal.timeout(DEF_TIMEOUT),
): Promise<CheckedTarget | OutboundFail> {
  const url = parseTarget(val);
  if (!url) return fail("invalid_target");
  const host = stripBrackets(url.hostname);
  if (isCloudMetadataHostOrIp(host.replace(/\.+$/, ""))) return fail("outbound_blocked");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  try {
    sig.throwIfAborted();
    const lookup: NonNullable<PushOutboundGuardOptions["lookup"]> = opts.lookup ?? dnsLookup;
    const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await raceAbort(() => lookup(host, { all: true, verbatim: true }), sig);
    sig.throwIfAborted();
    const pol = { forbiddenSelfPorts: opts.getForbiddenSelfPorts(), selfIps: normIps((opts.getSelfIps ?? sysIps)()) };
    if (isLoopbackHost(host) && pol.forbiddenSelfPorts.has(port)) return fail("outbound_blocked");
    let sel: CheckedTarget | undefined;
    for (const { address, family } of addrs) {
      if ((family !== 4 && family !== 6) || isIP(address) !== family) return fail("outbound_blocked");
      const dec = checkAddr(address, port, pol);
      if (!dec.ok) return dec;
      if (sel) sel.direct ||= dec.direct;
      else sel = { ok: true, url, address, family, direct: dec.direct || isPrivateOrLoopbackHost(host) };
    }
    return sel ?? fail("transport_error");
  } catch (e) { return netFail(sig, e); }
}

function readRes(inc: IncomingMessage, limit: number, resolve: (r: PushOutboundHttpResult) => void, reject: (e: Error) => void) {
  const st = inc.statusCode ?? 0, ok = st >= 200 && st < 300;
  inc.once("error", reject);
  const stop = (r: OutboundFail) => { resolve(r); inc.destroy(); };
  if (st >= 300 && st < 400) return stop(fail("outbound_blocked", st));
  const over = () => stop(ok ? fail("transport_error") : fail("http_error", st));
  if (Number(inc.headers["content-length"]) > limit) return over();
  const chunks: Buffer[] = []; let len = 0;
  inc.on("data", (c: Buffer) => { if ((len += c.length) > limit) return over(); if (ok) chunks.push(c); })
    .once("end", () => { if (len <= limit) resolve(ok ? { ok: true, status: st, bodyText: Buffer.concat(chunks, len).toString("utf8") } : fail("http_error", st)); });
}

async function sendPinned(req: PushOutboundHttpRequest, t: CheckedTarget, opts: PushOutboundGuardOptions, sig: AbortSignal, authorize?: PushAuthorization): Promise<PushOutboundHttpResult> {
  const { url } = t, host = stripBrackets(url.hostname), ca = opts.tlsOptions?.ca;
  // Proxy selection needs the origin only. Telegram embeds its bot token in the path.
  const proxy = t.direct ? undefined : (opts.resolveProxy ?? resolveHttpProxyUrlForTarget)(new URL(url.origin));
  if (proxy && proxy.protocol !== "http:" && proxy.protocol !== "https:") return fail("transport_error");
  const auth = proxy ? proxyBasicAuth(proxy) : undefined;
  const agent = proxy
    ? new HttpsProxyAgent(proxy.origin, { ca, signal: sig, rejectUnauthorized: true, headers: auth ? { "Proxy-Authorization": auth } : undefined })
    : undefined;
  const servername = isIP(host) ? "" : host.replace(/\.+$/, "");
  if (agent) {
    const connect = agent.connect.bind(agent);
    agent.connect = (r, o) => {
      const pinned = { ...o, host: t.address, signal: sig, ...(o.secureEndpoint && { servername }) };
      return connect(r, pinned);
    };
  }
  const lookup: LookupFunction = (_h, o, cb) =>
    (o.all ? cb(null, [{ address: t.address, family: t.family }]) : cb(null, t.address, t.family));
  try {
    const limit = Number.isFinite(req.maxResponseBytes) ? Math.min(MAX_RES, Math.max(0, Math.floor(req.maxResponseBytes!))) : MAX_RES;
    const headers: Record<string, string> = {
      ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !OWNED_HDRS.has(k.toLowerCase()))),
      host: url.host, "content-length": String(Buffer.byteLength(req.body)), "accept-encoding": "identity",
    };
    return await new Promise<PushOutboundHttpResult>((resolve, reject) => {
      sig.throwIfAborted();
      const r = (url.protocol === "https:" ? httpsReq : httpReq)(url, {
        method: "POST", headers, agent: agent ?? false, lookup, signal: sig, ca, rejectUnauthorized: true, servername,
        checkServerIdentity: (_n, cert) => checkServerIdentity(host, cert),
      }, (inc) => readRes(inc, limit, resolve, reject));
      r.once("error", reject).once("upgrade", (res, sock) => { sock.destroy(); resolve(fail("http_error", res.statusCode)); });
      if (!authorize) { r.end(req.body); return; }
      // A queued request may have waited for DNS, a proxy tunnel or TLS. Check again before writing any body.
      const send = async () => {
        try {
          if (!await authorize() || sig.aborted || r.destroyed) { resolve(fail("outbound_blocked")); r.destroy(); return; }
          r.end(req.body);
        } catch (e) { r.destroy(); reject(e); }
      };
      r.once("socket", (s) => {
        if (s.connecting) s.once(url.protocol === "https:" ? "secureConnect" : "connect", send);
        else void send();
      });
    });
  } finally { agent?.destroy(); }
}

export function createPushOutboundRequester(opts: PushOutboundGuardOptions): PushOutboundRequester {
  return async (req, extSig, authorize) => {
    if (req.method !== "POST" || typeof req.body !== "string") return fail("invalid_target");
    const ms = Number.isFinite(req.timeoutMs) ? Math.min(2_147_483_647, Math.floor(req.timeoutMs!)) : DEF_TIMEOUT;
    if (ms <= 0) return fail("timeout");
    const dl = AbortSignal.timeout(ms), sig = extSig ? AbortSignal.any([extSig, dl]) : dl;
    try { const t = await validatePushOutboundTarget(req.url, opts, sig); return t.ok ? await sendPinned(req, t, opts, sig, authorize) : t; }
    catch (e) { return netFail(sig, e); }
  };
}
