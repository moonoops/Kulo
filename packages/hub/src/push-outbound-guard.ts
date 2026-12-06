import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import { checkServerIdentity, type ConnectionOptions } from "node:tls";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { HttpsProxyAgent } from "https-proxy-agent";
import { isCloudMetadataHostOrIp, isFakeIpAddress, isLoopbackHost, isPrivateOrLoopbackHost } from "./net-policy.js";
import { proxyBasicAuth, raceAbort, stripBrackets } from "./push-vault-store.js";

export interface PushOutboundHttpRequest {
  url: string; method: "POST"; headers: Record<string, string>; body: string;
  timeoutMs?: number; maxResponseBytes?: number;
}
interface PushOutboundFailure {
  ok: false; code: "invalid_target" | "outbound_blocked" | "transport_error" | "timeout" | "http_error";
  status?: number; detail?: string;
}
export type PushOutboundHttpResult = { ok: true; status: number; bodyText: string } | PushOutboundFailure;
export type PushOutboundRequester = (req: PushOutboundHttpRequest, signal?: AbortSignal) => Promise<PushOutboundHttpResult>;
export interface PushOutboundGuardOptions {
  getForbiddenSelfPorts: () => ReadonlySet<number>;
  getSelfIps?: () => ReadonlySet<string>;
  lookup?: (host: string, opts: { all: true; verbatim: true }) => Promise<readonly { address: string; family: number }[]>;
  tlsOptions?: Pick<ConnectionOptions, "ca">;
  resolveProxy?: (url: URL) => URL | undefined;
}
interface AddressPolicy { forbiddenSelfPorts: ReadonlySet<number>; selfIps: ReadonlySet<string> }
type AddressDecision = { ok: true; direct: boolean } | PushOutboundFailure;
interface CheckedTarget { ok: true; url: URL; address: string; family: 4 | 6; direct: boolean }

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 65_536;
const OWNED_HEADERS = new Set([
  "host", "connection", "content-length", "transfer-encoding", "expect",
  "upgrade", "proxy-authorization", "proxy-connection", "accept-encoding",
]);

const fail = (code: PushOutboundFailure["code"], status?: number): PushOutboundFailure =>
  status === undefined ? { ok: false, code } : { ok: false, code, status };

const transportFailure = (signal: AbortSignal, err: unknown): PushOutboundFailure => {
  const timedOut = signal.aborted ? signal.reason?.name === "TimeoutError"
    : err instanceof Error && (err as NodeJS.ErrnoException).code === "ETIMEDOUT";
  return fail(timedOut ? "timeout" : "transport_error");
};

function parseTarget(value: string): URL | undefined {
  if (typeof value !== "string" || /[\\\s\u0000-\u001f\u007f-\u009f]/u.test(value)) return;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@")) return;
  try {
    const u = new URL(value);
    return u.hostname && u.port !== "0" && !u.username && !u.password ? u : undefined;
  } catch { return; }
}

function addressForms(raw: string): string[] {
  const addr = stripBrackets(raw);
  if (isIP(addr) === 4) return [addr];
  if (addr.includes("%") || isIP(addr) !== 6) return [];
  const ip = new URL(`http://[${addr}]`).hostname.slice(1, -1);
  if (ip === "::1" || !(ip.startsWith("::") || ip.startsWith("64:ff9b:"))) return [ip];
  const [head = "", tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const words = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  const bytes = Buffer.from(words.map((w) => w.padStart(4, "0")).join(""), "hex");
  const isZero = (start: number, end: number) => bytes.subarray(start, end).every((b) => b === 0);
  const lowV4 = bytes.subarray(12).join("."), nat64 = bytes.readUInt32BE(0) === 0x0064ff9b;
  if ((isZero(0, 10) && [0, 0xffff].includes(bytes.readUInt16BE(10))) || (nat64 && isZero(4, 12))) return [ip, lowV4];
  if (nat64 && bytes.readUInt16BE(4) === 1) {
    if (isZero(6, 12)) return [ip, lowV4];
    const rfcV4 = [bytes[6], bytes[7], bytes[9], bytes[10]].join(".");
    return bytes.readUInt32BE(12) === 0 ? [ip, rfcV4] : [ip, rfcV4, lowV4];
  }
  return [ip];
}

const systemIps = () => new Set(Object.values(networkInterfaces()).flatMap((e) => (e ?? []).map((x) => x.address)));
const normSelfIps = (ips: ReadonlySet<string>) => new Set([...ips].flatMap((ip) => addressForms(ip.split("%", 1)[0]!)));

function checkAddress(address: string, port: number, policy: AddressPolicy): AddressDecision {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return fail("invalid_target");
  const forms = addressForms(address);
  if (!forms.length || forms.some((ip) => isCloudMetadataHostOrIp(ip) || isFakeIpAddress(ip) ||
      (isIP(ip) === 4 && Number(ip.split(".", 1)[0]) >= 224) || /^ff[\da-f]{2}:/.test(ip))) return fail("outbound_blocked");
  const self = forms.some((ip) => isLoopbackHost(ip) || policy.selfIps.has(ip));
  if (self && policy.forbiddenSelfPorts.has(port)) return fail("outbound_blocked");
  return { ok: true, direct: self || forms.some(isPrivateOrLoopbackHost) };
}

export const evaluatePushOutboundAddress = (address: string, port: number, policy: AddressPolicy): AddressDecision =>
  checkAddress(address, port, { ...policy, selfIps: normSelfIps(policy.selfIps) });

async function resolveAddresses(host: string, opts: PushOutboundGuardOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const family = isIP(host);
  if (family) return [{ address: host, family }];
  const lookup: NonNullable<PushOutboundGuardOptions["lookup"]> = opts.lookup ?? dnsLookup;
  return raceAbort(() => lookup(host, { all: true, verbatim: true }), signal);
}

export async function validatePushOutboundTarget(
  value: string, options: PushOutboundGuardOptions, signal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
): Promise<CheckedTarget | PushOutboundFailure> {
  const url = parseTarget(value);
  if (!url) return fail("invalid_target");
  const host = stripBrackets(url.hostname);
  if (isCloudMetadataHostOrIp(host.replace(/\.+$/, ""))) return fail("outbound_blocked");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  try {
    const addresses = await resolveAddresses(host, options, signal);
    signal.throwIfAborted();
    const policy = { forbiddenSelfPorts: options.getForbiddenSelfPorts(), selfIps: normSelfIps((options.getSelfIps ?? systemIps)()) };
    if (isLoopbackHost(host) && policy.forbiddenSelfPorts.has(port)) return fail("outbound_blocked");
    let selected: CheckedTarget | undefined;
    for (const { address, family } of addresses) {
      if ((family !== 4 && family !== 6) || isIP(address) !== family) return fail("outbound_blocked");
      const dec = checkAddress(address, port, policy);
      if (!dec.ok) return dec;
      if (selected) selected.direct ||= dec.direct;
      else selected = { ok: true, url, address, family, direct: dec.direct || isPrivateOrLoopbackHost(host) };
    }
    return selected ?? fail("transport_error");
  } catch (err) { return transportFailure(signal, err); }
}

function readResponse(incoming: IncomingMessage, limit: number, resolve: (r: PushOutboundHttpResult) => void, reject: (e: Error) => void): void {
  const status = incoming.statusCode ?? 0, ok = status >= 200 && status < 300;
  incoming.once("error", reject);
  const stop = (r: PushOutboundFailure) => { resolve(r); incoming.destroy(); };
  if (status >= 300 && status < 400) return stop(fail("outbound_blocked", status));
  const overflow = () => stop(ok ? fail("transport_error") : fail("http_error", status));
  if (Number(incoming.headers["content-length"]) > limit) return overflow();
  const chunks: Buffer[] = []; let length = 0;
  incoming.on("data", (chunk: Buffer) => {
    if ((length += chunk.length) > limit) return overflow();
    if (ok) chunks.push(chunk);
  }).once("end", () => {
    if (length <= limit) resolve(ok ? { ok: true, status, bodyText: Buffer.concat(chunks, length).toString("utf8") } : fail("http_error", status));
  });
}

async function sendPinned(
  req: PushOutboundHttpRequest, target: CheckedTarget, opts: PushOutboundGuardOptions, signal: AbortSignal,
): Promise<PushOutboundHttpResult> {
  const { url } = target, host = stripBrackets(url.hostname);
  const proxy = target.direct ? undefined : (opts.resolveProxy ?? resolveHttpProxyUrlForTarget)(new URL(url.href));
  if (proxy && proxy.protocol !== "http:" && proxy.protocol !== "https:") return fail("transport_error");
  const ca = opts.tlsOptions?.ca, auth = proxy ? proxyBasicAuth(proxy) : undefined;
  const agent = proxy ? new HttpsProxyAgent(proxy.origin, {
    ca, signal, rejectUnauthorized: true, headers: auth ? { "Proxy-Authorization": auth } : undefined,
  }) : undefined;
  const servername = isIP(host) ? "" : host.replace(/\.$/, "");
  if (agent) {
    const connect = agent.connect.bind(agent);
    agent.connect = (r, o) => {
      const pinned = { ...o, host: target.address, signal, ...(o.secureEndpoint && { servername }) };
      return connect(r, pinned);
    };
  }
  const lookup: LookupFunction = (_h, o, cb) =>
    o.all ? cb(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family);
  try {
    const limit = Number.isFinite(req.maxResponseBytes) ? Math.min(MAX_RESPONSE_BYTES, Math.max(0, Math.floor(req.maxResponseBytes!))) : MAX_RESPONSE_BYTES;
    const headers: Record<string, string> = {
      ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !OWNED_HEADERS.has(k.toLowerCase()))),
      host: url.host, "content-length": String(Buffer.byteLength(req.body)), "accept-encoding": "identity",
    };
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    return await new Promise<PushOutboundHttpResult>((resolve, reject) => {
      signal.throwIfAborted();
      const request = transport(url, {
        method: "POST", headers, agent: agent ?? false, lookup, signal, ca, rejectUnauthorized: true, servername,
        checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert),
      }, (incoming) => readResponse(incoming, limit, resolve, reject));
      request.once("error", reject).once("upgrade", (res, sock) => { sock.destroy(); resolve(fail("http_error", res.statusCode)); });
      request.end(req.body);
    });
  } finally { agent?.destroy(); }
}

export function createPushOutboundRequester(options: PushOutboundGuardOptions): PushOutboundRequester {
  return async (req, externalSignal) => {
    if (req.method !== "POST" || typeof req.body !== "string") return fail("invalid_target");
    const timeoutMs = Number.isFinite(req.timeoutMs) ? Math.min(2_147_483_647, Math.floor(req.timeoutMs!)) : DEFAULT_TIMEOUT_MS;
    if (timeoutMs <= 0) return fail("timeout");
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal ? AbortSignal.any([externalSignal, deadline]) : deadline;
    try {
      const target = await validatePushOutboundTarget(req.url, options, signal);
      return target.ok ? await sendPinned(req, target, options, signal) : target;
    } catch (err) { return transportFailure(signal, err); }
  };
}
