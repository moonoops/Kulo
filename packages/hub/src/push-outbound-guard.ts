import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import { checkServerIdentity, type ConnectionOptions } from "node:tls";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { HttpsProxyAgent } from "https-proxy-agent";
import { isCloudMetadataHostOrIp, isFakeIpAddress, isLoopbackHost, isPrivateOrLoopbackHost } from "./net-policy.js";

export interface PushOutboundHttpRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

interface PushOutboundFailure {
  ok: false;
  code: "invalid_target" | "outbound_blocked" | "transport_error" | "timeout" | "http_error";
  status?: number;
  detail?: string;
}

export type PushOutboundHttpResult = { ok: true; status: number; bodyText: string } | PushOutboundFailure;
export type PushOutboundRequester = (req: PushOutboundHttpRequest, signal?: AbortSignal) => Promise<PushOutboundHttpResult>;

interface DnsAddress { address: string; family: number }
export interface PushOutboundGuardOptions {
  getForbiddenSelfPorts: () => ReadonlySet<number>;
  getSelfIps?: () => ReadonlySet<string>;
  lookup?: (host: string, opts: { all: true; verbatim: true }) => Promise<readonly DnsAddress[]>;
  tlsOptions?: Pick<ConnectionOptions, "ca">;
  resolveProxy?: (url: URL) => URL | undefined;
}

interface AddressPolicy { forbiddenSelfPorts: ReadonlySet<number>; selfIps: ReadonlySet<string> }
type AddressDecision = { ok: true; direct: boolean } | PushOutboundFailure;
interface CheckedTarget { ok: true; url: URL; address: string; family: 4 | 6; direct: boolean }

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 65_536;
const OWNED_HEADERS = new Set([
  "host", "connection", "content-length", "transfer-encoding", "expect", "upgrade",
  "proxy-authorization", "proxy-connection", "accept-encoding",
]);

function failure(code: PushOutboundFailure["code"], status?: number): PushOutboundFailure {
  return status === undefined ? { ok: false, code } : { ok: false, code, status };
}

function transportFailure(signal: AbortSignal, error: unknown): PushOutboundFailure {
  const timedOut = signal.aborted ? signal.reason?.name === "TimeoutError" :
    error instanceof Error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  return failure(timedOut ? "timeout" : "transport_error");
}

function parseTarget(value: string): URL | undefined {
  if (typeof value !== "string" || /[\\\s\u0000-\u001f\u007f-\u009f]/u.test(value)) return undefined;
  // WHATWG removes empty userinfo and repairs missing authority delimiters.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@")) return undefined;
  try {
    const url = new URL(value);
    return url.hostname && url.port !== "0" && !url.username && !url.password ? url : undefined;
  } catch { return undefined; }
}

function addressForms(raw: string): string[] {
  const address = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (isIP(address) === 4) return [address];
  if (address.includes("%") || isIP(address) !== 6) return [];
  // The URL serializer canonicalizes dotted tails, leading zeroes and compression.
  const ip = new URL(`http://[${address}]`).hostname.slice(1, -1);
  if (ip === "::1" || !(ip.startsWith("::") || ip.startsWith("64:ff9b:"))) return [ip];
  const [head = "", tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const words = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  const bytes = Buffer.from(words.map(word => word.padStart(4, "0")).join(""), "hex");
  const zero = (byte: number) => byte === 0;
  const lowV4 = bytes.subarray(12).join(".");
  const mappedOrCompatible = bytes.subarray(0, 10).every(zero) && [0, 0xffff].includes(bytes.readUInt16BE(10));
  const nat64 = bytes.readUInt32BE(0) === 0x0064ff9b;
  if (mappedOrCompatible || (nat64 && bytes.subarray(4, 12).every(zero))) return [ip, lowV4];
  if (nat64 && bytes.readUInt16BE(4) === 1) {
    // RFC 6052 /48 splits IPv4 around the reserved u octet. Also recognize a /96 under the local prefix.
    if (bytes.subarray(6, 12).every(zero)) return [ip, lowV4];
    const rfcV4 = [bytes[6], bytes[7], bytes[9], bytes[10]].join(".");
    return bytes.readUInt32BE(12) === 0 ? [ip, rfcV4] : [ip, rfcV4, lowV4];
  }
  return [ip];
}

function systemIps(): Set<string> {
  return new Set(Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).map(entry => entry.address)));
}

function normalizedSelfIps(ips: ReadonlySet<string>): Set<string> {
  return new Set([...ips].flatMap(ip => addressForms(ip.split("%", 1)[0]!)));
}

function addressDecision(address: string, port: number, policy: AddressPolicy): AddressDecision {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return failure("invalid_target");
  const forms = addressForms(address);
  if (!forms.length || forms.some(ip => isCloudMetadataHostOrIp(ip) || isFakeIpAddress(ip) ||
    (isIP(ip) === 4 && Number(ip.split(".", 1)[0]) >= 224) || /^ff[\da-f]{2}:/.test(ip))) {
    return failure("outbound_blocked");
  }
  const self = forms.some(ip => isLoopbackHost(ip) || policy.selfIps.has(ip));
  if (self && policy.forbiddenSelfPorts.has(port)) return failure("outbound_blocked");
  return { ok: true, direct: self || forms.some(isPrivateOrLoopbackHost) };
}

export function evaluatePushOutboundAddress(address: string, port: number, policy: AddressPolicy): AddressDecision {
  return addressDecision(address, port, { ...policy, selfIps: normalizedSelfIps(policy.selfIps) });
}

async function resolveAddresses(host: string, options: PushOutboundGuardOptions, signal: AbortSignal): Promise<readonly DnsAddress[]> {
  signal.throwIfAborted();
  const family = isIP(host);
  if (family) return [{ address: host, family }];
  // getaddrinfo has no AbortSignal. A late result must never start a connection.
  const lookup: NonNullable<PushOutboundGuardOptions["lookup"]> = options.lookup ?? dnsLookup;
  const pending = lookup(host, { all: true, verbatim: true });
  let onAbort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

export async function validatePushOutboundTarget(value: string, options: PushOutboundGuardOptions,
  signal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS)): Promise<CheckedTarget | PushOutboundFailure> {
  const url = parseTarget(value);
  if (!url) return failure("invalid_target");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isCloudMetadataHostOrIp(host.replace(/\.+$/, ""))) return failure("outbound_blocked");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  try {
    const addresses = await resolveAddresses(host, options, signal);
    signal.throwIfAborted();
    const policy = { forbiddenSelfPorts: options.getForbiddenSelfPorts(), selfIps: normalizedSelfIps((options.getSelfIps ?? systemIps)()) };
    if (isLoopbackHost(host) && policy.forbiddenSelfPorts.has(port)) return failure("outbound_blocked");
    let selected: CheckedTarget | undefined;
    for (const { address, family } of addresses) {
      if ((family !== 4 && family !== 6) || isIP(address) !== family) return failure("outbound_blocked");
      const decision = addressDecision(address, port, policy);
      if (!decision.ok) return decision;
      if (selected) selected.direct ||= decision.direct;
      else selected = { ok: true, url, address, family, direct: decision.direct || isPrivateOrLoopbackHost(host) };
    }
    return selected ?? failure("transport_error");
  } catch (error) { return transportFailure(signal, error); }
}

function pinnedLookup(target: CheckedTarget): LookupFunction {
  return (_hostname, opts, callback) => {
    if (opts.all) callback(null, [{ address: target.address, family: target.family }]);
    else callback(null, target.address, target.family);
  };
}

function readResponse(incoming: IncomingMessage, limit: number, resolve: (result: PushOutboundHttpResult) => void,
  reject: (error: Error) => void): void {
  const status = incoming.statusCode ?? 0;
  incoming.once("error", reject);
  const stop = (result: PushOutboundFailure) => {
    resolve(result);
    incoming.destroy();
  };
  if (status >= 300 && status < 400) return stop(failure("outbound_blocked", status));
  const successful = status >= 200 && status < 300;
  const overflow = () => stop(successful ? failure("transport_error") : failure("http_error", status));
  if (Number(incoming.headers["content-length"]) > limit) return overflow();
  const chunks: Buffer[] = [];
  let length = 0;
  incoming.on("data", (chunk: Buffer) => {
    length += chunk.length;
    if (length > limit) return overflow();
    if (successful) chunks.push(chunk);
  });
  incoming.once("end", () => {
    if (length > limit) return;
    resolve(successful ? { ok: true, status, bodyText: Buffer.concat(chunks, length).toString("utf8") } : failure("http_error", status));
  });
}

async function sendPinned(req: PushOutboundHttpRequest, target: CheckedTarget, options: PushOutboundGuardOptions,
  signal: AbortSignal): Promise<PushOutboundHttpResult> {
  const { url } = target;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const proxy = target.direct ? undefined : (options.resolveProxy ?? resolveHttpProxyUrlForTarget)(new URL(url.href));
  if (proxy && proxy.protocol !== "http:" && proxy.protocol !== "https:") return failure("transport_error");
  // Cancellation must reach the proxy's TCP/TLS socket even before CONNECT receives a response.
  const ca = options.tlsOptions?.ca;
  // Decode credentials before opening a socket. The agent may include its input URL in debug output.
  const auth = proxy && (proxy.username || proxy.password)
    ? Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64") : undefined;
  const agent = proxy ? new HttpsProxyAgent(proxy.origin, {
    ca, signal, rejectUnauthorized: true, headers: auth ? { "Proxy-Authorization": `Basic ${auth}` } : undefined,
  }) : undefined;
  const servername = isIP(host) ? "" : host.replace(/\.$/, "");
  if (agent) {
    const connect = agent.connect.bind(agent);
    agent.connect = (request, opts) => {
      const pinned = { ...opts, host: target.address, signal, ...(opts.secureEndpoint && { servername }) };
      return connect(request, pinned);
    };
  }
  try {
    const limit = Number.isFinite(req.maxResponseBytes)
      ? Math.min(MAX_RESPONSE_BYTES, Math.max(0, Math.floor(req.maxResponseBytes!))) : MAX_RESPONSE_BYTES;
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) => !OWNED_HEADERS.has(key.toLowerCase())));
    headers.host = url.host;
    headers["content-length"] = String(Buffer.byteLength(req.body));
    headers["accept-encoding"] = "identity";
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    return await new Promise<PushOutboundHttpResult>((resolve, reject) => {
      signal.throwIfAborted();
      const request = transport(url, {
        method: "POST", headers, agent: agent ?? false, lookup: pinnedLookup(target), signal,
        ca, rejectUnauthorized: true, servername,
        // A tunnel's underlying socket belongs to the proxy. Always verify the original destination, including IP SANs.
        checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert),
      }, incoming => readResponse(incoming, limit, resolve, reject));
      request.once("error", reject);
      request.once("upgrade", (response, socket) => { socket.destroy(); resolve(failure("http_error", response.statusCode)); });
      request.end(req.body);
    });
  } finally { agent?.destroy(); }
}

export function createPushOutboundRequester(options: PushOutboundGuardOptions): PushOutboundRequester {
  return async (req, externalSignal) => {
    if (req.method !== "POST" || typeof req.body !== "string") return failure("invalid_target");
    const timeoutMs = Number.isFinite(req.timeoutMs) ? Math.min(2_147_483_647, Math.floor(req.timeoutMs!)) : DEFAULT_TIMEOUT_MS;
    if (timeoutMs <= 0) return failure("timeout");
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal ? AbortSignal.any([externalSignal, deadline]) : deadline;
    try {
      const target = await validatePushOutboundTarget(req.url, options, signal);
      if (!target.ok) return target;
      return await sendPinned(req, target, options, signal);
    } catch (error) { return transportFailure(signal, error); }
  };
}
