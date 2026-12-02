import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createPushOutboundRequester, evaluatePushOutboundAddress, validatePushOutboundTarget,
  type PushOutboundGuardOptions, type PushOutboundHttpRequest,
} from "../packages/hub/src/push-outbound-guard.js";

const hostname = "push.example.test";
const publicV4 = "8.8.8.8";
const publicV6 = "2606:4700:4700::1111";
const selfV4 = "192.168.50.19";
const selfV6 = "fd42:1234::7";
const selfGlobal = "2606:4700::7";
const hubPort = 47123;
const policy = { selfIps: new Set([selfV4, selfV6, selfGlobal]), forbiddenSelfPorts: new Set([hubPort]) };
const blocked = { ok: false, code: "outbound_blocked" };

function options(overrides: Partial<PushOutboundGuardOptions> = {}): PushOutboundGuardOptions {
  return { getForbiddenSelfPorts: () => policy.forbiddenSelfPorts, getSelfIps: () => policy.selfIps, ...overrides };
}

function record(address: string) {
  const family = net.isIP(address);
  if (!family) throw new Error("Expected an IP address in the DNS fixture");
  return { address, family };
}

function post(url: string, overrides: Partial<PushOutboundHttpRequest> = {}): PushOutboundHttpRequest {
  return { url, method: "POST", headers: { "content-type": "text/plain" }, body: "通知", timeoutMs: 2500, ...overrides };
}

describe("push outbound address policy", () => {
  it.each([
    ["cloud metadata and link-local", [
      "169.254.169.254", "169.254.0.42", "100.100.100.200", "fd00:ec2::254",
      "FD00:0EC2:0:0:0:0:0:0254", "fe80::1", "febf::1234",
    ]],
    ["mapped and compatible IPv4", [
      "::ffff:169.254.169.254", "::ffff:100.100.100.200", "0:0:0:0:0:ffff:6464:64c8", "::a9fe:a9fe", "::100.100.100.200",
      "0:0:0:0:0:0:a9fe:a9fe", "::ffff:198.18.1.1", "::224.0.0.1",
    ]],
    ["NAT64", [
      "64:ff9b::a9fe:a9fe", "64:ff9b::169.254.169.254", "64:ff9b::100.100.100.200",
      // /48 RFC 6052 uses two IPv4 bytes before the reserved u octet and two after it.
      "64:ff9b:1:a9fe:a9:fe00::", "64:ff9b:1:6464:64:c800::",
      "64:ff9b:1::a9fe:a9fe", "64:ff9b:1::6464:64c8",
    ]],
    ["unspecified, multicast, broadcast and reserved space", [
      "0.0.0.0", "0.31.7.52", "::", "0:0:0:0:0:0:0:0", "224.0.0.1", "239.255.255.255",
      "240.0.0.1", "255.255.255.255", "ff02::1", "ff0e::1234",
    ]],
    ["Fake-IP", ["198.18.0.0", "198.18.0.1", "198.19.255.255", "::ffff:c612:0001", "64:ff9b::c613:1234"]],
  ] satisfies [string, string[]][])("blocks %s on ordinary provider ports", (_group, addresses) => {
    for (const address of addresses) expect(evaluatePushOutboundAddress(address, 443, policy), address).toMatchObject(blocked);
  });

  it("permits public IPs and routes private networks directly, including endpoints on another machine's Hub port", () => {
    for (const address of [publicV4, publicV6]) {
      expect(evaluatePushOutboundAddress(address, hubPort, policy), address).toMatchObject({ ok: true, direct: false });
    }
    for (const address of [
      "10.17.8.3", "172.16.0.1", "172.31.255.253", "192.168.50.20", "100.64.0.1", "100.127.255.254",
      "100.100.100.201", "fc01::7", "fd12::1", "fdab::cafe", "::ffff:10.0.0.5", "64:ff9b:1:a00:0:500::", "64:ff9b:1::a00:5",
    ]) {
      expect(evaluatePushOutboundAddress(address, hubPort, policy), address).toMatchObject({ ok: true, direct: true });
    }
  });

  it("protects every local interface and loopback alias only on live Hub ports", () => {
    for (const address of [
      "127.0.0.1", "127.254.1.3", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.1.8", "::7f00:108",
      "64:ff9b::7f00:1", "64:ff9b::7f00:108", "::ffff:127.0.0.1", selfV4, "::ffff:c0a8:3213", "::192.168.50.19",
      selfV6, "FD42:1234:0000:0000:0000:0000:0000:0007", selfGlobal,
    ]) {
      expect(evaluatePushOutboundAddress(address, hubPort, policy), address).toMatchObject(blocked);
      expect(evaluatePushOutboundAddress(address, hubPort + 1, policy), address).toMatchObject({ ok: true, direct: true });
    }
  });
});

describe("push outbound target validation", () => {
  it("rejects invalid schemes, authorities, credentials and ports before DNS", async () => {
    const lookup = vi.fn().mockResolvedValue([record(publicV4)]);
    for (const value of [
      "/relative", "//push.example.test/event", "file:///event", "ftp://push.example.test/event",
      "https://owner:example@push.example.test/event", "https://@push.example.test/event",
      "https://push.example.test:0/event", "https://push.example.test:65536/event", "https:///event",
      "http://push.example.test\\path", "http://push.example.test/e\nvent",
    ]) {
      expect(await validatePushOutboundTarget(value, options({ lookup })), value).toMatchObject({ ok: false, code: "invalid_target" });
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("blocks known metadata names and protected literals before DNS", async () => {
    const lookup = vi.fn().mockResolvedValue([record(publicV4)]);
    for (const value of [
      "http://metadata.google.internal/", "https://METADATA.GOOGLE.INTERNAL./", "https://metadata.goog/",
      "http://100.100.100.200/", "http://[fd00:ec2::254]/", "https://[64:ff9b:1:a9fe:a9:fe00::]/",
    ]) {
      expect(await validatePushOutboundTarget(value, options({ lookup })), value).toMatchObject(blocked);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("uses default HTTP and HTTPS ports when checking self targets", async () => {
    const opts = options({ getForbiddenSelfPorts: () => new Set([80, 443]) });
    expect(await validatePushOutboundTarget("http://127.0.0.2/", opts)).toMatchObject(blocked);
    expect(await validatePushOutboundTarget("https://[::1]/", opts)).toMatchObject(blocked);
    expect(await validatePushOutboundTarget("https://127.0.0.2:8443/", opts)).toMatchObject({ ok: true, direct: true });
  });

  it("protects addresses from each OS interface when no self-IP override is supplied", async () => {
    const addresses = Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).map(entry => entry.address));
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) {
      const result = await validatePushOutboundTarget(`https://${hostname}:${hubPort}/`, {
        getForbiddenSelfPorts: () => new Set([hubPort]), lookup: async () => [record(address.split("%", 1)[0]!)],
      });
      expect(result.ok ? "permitted" : result.code).toBe("outbound_blocked");
    }
  });

  it("rejects a whole DNS answer containing metadata or a local Hub service, in either address order", async () => {
    const target = `https://${hostname}:${hubPort}/send`;
    for (const forbidden of ["169.254.169.254", "100.100.100.200", "fd00:ec2::254", selfV4, selfV6, "::ffff:c0a8:3213"]) {
      for (const answers of [[publicV4, forbidden], [forbidden, publicV6]]) {
        const lookup = vi.fn().mockResolvedValue(answers.map(record));
        expect(await validatePushOutboundTarget(target, options({ lookup })), answers.join(", ")).toMatchObject(blocked);
        expect(lookup).toHaveBeenCalledExactlyOnceWith(hostname, { all: true, verbatim: true });
      }
    }
  });

  it("requires a direct connection when any allowed DNS answer is private or belongs to this machine", async () => {
    const target = `https://${hostname}:${hubPort + 1}/send`;
    for (const local of ["10.0.0.2", selfGlobal]) {
      const lookup = vi.fn().mockResolvedValue([record(publicV4), record(local)]);
      expect(await validatePushOutboundTarget(target, options({ lookup }))).toMatchObject({ ok: true, direct: true });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(hostname, { all: true, verbatim: true });
    }
  });

  it("reads the current interface and port sets after pending DNS and refreshes them on the next send", async () => {
    let ports = new Set<number>();
    let ips = new Set<string>();
    const queried = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<ReturnType<typeof record>[]>();
    const lookup = vi.fn(async () => { queried.resolve(); return answer.promise; });
    const opts = options({ getForbiddenSelfPorts: () => ports, getSelfIps: () => ips, lookup });
    const target = `http://${hostname}:${hubPort}/`;
    const pending = validatePushOutboundTarget(target, opts);
    await queried.promise;
    ports = new Set([hubPort]);
    ips = new Set([selfV4]);
    answer.resolve([record(selfV4)]);
    expect(await pending).toMatchObject(blocked);
    ports = new Set();
    expect(await validatePushOutboundTarget(target, opts)).toMatchObject({ ok: true, address: selfV4, family: 4, direct: true });
  });

  it("reports DNS failure without exposing resolver diagnostics", async () => {
    const lookup = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("resolver-private-fixture"));
    const send = createPushOutboundRequester(options({ lookup }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await send(post(`https://${hostname}/`));
      expect(result).toMatchObject({ ok: false, code: "transport_error" });
      expect(JSON.stringify(result)).not.toContain("resolver-private-fixture");
    }
  });

  it("reports an unsupported proxy scheme before connecting", async () => {
    const resolveProxy = vi.fn(() => new URL("socks5://proxy.example.test:1080"));
    const send = createPushOutboundRequester(options({ lookup: async () => [record(publicV4)], resolveProxy }));
    expect(await send(post(`https://${hostname}/`))).toMatchObject({ ok: false, code: "transport_error" });
    expect(resolveProxy).toHaveBeenCalledOnce();
  });

  it("bounds a stalled DNS lookup and accepts cancellation while lookup is pending", async () => {
    const queried = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<ReturnType<typeof record>[]>();
    const lookup = vi.fn().mockImplementationOnce(() => answer.promise)
      .mockImplementationOnce(() => { queried.resolve(); return answer.promise; });
    const send = createPushOutboundRequester(options({ lookup }));
    const url = `https://${hostname}/`;
    try {
      expect(await send(post(url, { timeoutMs: 50 }))).toMatchObject({ ok: false, code: "timeout" });
      const controller = new AbortController();
      const pending = send(post(url), controller.signal);
      await queried.promise;
      controller.abort();
      expect(await pending).toMatchObject({ ok: false, code: "transport_error" });
    } finally {
      answer.resolve([record("169.254.169.254")]);
    }
  }, 4000);
});

const cleanup: Array<() => Promise<void>> = [];

async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    for (const socket of sockets) socket.destroy();
  }));
  return (server.address() as net.AddressInfo).port;
}

function setProxyEnvironment(port: number) {
  for (const key of ["http_proxy", "https_proxy", "all_proxy", "ALL_PROXY"]) vi.stubEnv(key, undefined);
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY"]) vi.stubEnv(key, `http://127.0.0.1:${port}`);
  for (const key of ["no_proxy", "NO_PROXY"]) vi.stubEnv(key, "unrelated.example.test");
}

function makeCertificate() {
  const dir = mkdtempSync(join(tmpdir(), "kulo-push-outbound-"));
  const key = join(dir, "mock.key");
  const cert = join(dir, "mock.crt");
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${hostname}`,
      "-addext", `subjectAltName=DNS:${hostname}`], { stdio: "ignore" });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("push outbound HTTP transport", () => {
  let identity: ReturnType<typeof makeCertificate>;
  beforeAll(() => { identity = makeCertificate(); });
  afterEach(async () => {
    try { for (const close of cleanup.splice(0).reverse()) await close(); }
    finally { vi.unstubAllEnvs(); }
  });

  it("pins the validated DNS address, preserves the HTTP request, bypasses HTTP_PROXY and rechecks a retry", async () => {
    const requests: Array<{ host?: string; path?: string; body: string; method?: string }> = [];
    const port = await listen(http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ host: req.headers.host, path: req.url, body: Buffer.concat(chunks).toString("utf8"), method: req.method });
      res.writeHead(202).end("accepted");
    }));
    let proxyHits = 0;
    const proxy = http.createServer((_req, res) => { proxyHits++; res.writeHead(502).end(); });
    proxy.on("connect", (_req, client) => { proxyHits++; client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
    setProxyEnvironment(await listen(proxy));
    const target = post(`http://${hostname}:${port}/events?q=one`, { headers: { hOsT: "wrong.example.test" } });
    const previous = net.getDefaultAutoSelectFamily();
    try {
      for (const autoSelect of [true, false]) {
        net.setDefaultAutoSelectFamily(autoSelect);
        const lookup = vi.fn().mockResolvedValueOnce([record("127.0.0.1")]).mockResolvedValue([record("169.254.169.254")]);
        const send = createPushOutboundRequester(options({ lookup, getForbiddenSelfPorts: () => new Set() }));
        expect(await send(target)).toMatchObject({ ok: true, status: 202, bodyText: "accepted" });
        expect(lookup).toHaveBeenCalledExactlyOnceWith(hostname, { all: true, verbatim: true });
        expect(await send(target)).toMatchObject(blocked);
        expect(lookup).toHaveBeenCalledTimes(2);
      }
    } finally { net.setDefaultAutoSelectFamily(previous); }
    expect(requests).toEqual(Array(2).fill({ host: `${hostname}:${port}`, path: "/events?q=one", body: "通知", method: "POST" }));
    expect(proxyHits).toBe(0);
  });

  it("validates the direct TLS peer against the URL hostname and sends the original SNI and Host", async () => {
    const received: Array<{ sni: string | false | null; host?: string }> = [];
    const port = await listen(https.createServer(identity, (req, res) => {
      received.push({ sni: (req.socket as TLSSocket).servername, host: req.headers.host });
      res.end("ok");
    }));
    const send = createPushOutboundRequester(options({
      lookup: async () => [record("127.0.0.1")], getForbiddenSelfPorts: () => new Set(), tlsOptions: { ca: identity.cert },
    }));
    expect(await send(post(`https://${hostname}:${port}/`))).toMatchObject({ ok: true, status: 200, bodyText: "ok" });
    expect(await send(post(`https://other.example.test:${port}/`))).toMatchObject({ ok: false, code: "transport_error" });
    expect(received).toEqual([{ sni: hostname, host: `${hostname}:${port}` }]);
  });

  it("uses the checked IPv4 or IPv6 literal in CONNECT, with the original hostname inside the tunnel", async () => {
    const deliveries: Array<{ sni: string | false | null; host?: string; path?: string }> = [];
    const tlsPort = await listen(https.createServer(identity, (req, res) => {
      deliveries.push({ sni: (req.socket as TLSSocket).servername, host: req.headers.host, path: req.url });
      res.end("ok");
    }));
    const externalPort = 9443;
    const authorities = [`${publicV4}:${externalPort}`, `[${publicV6}]:${externalPort}`];
    const tunnels: Array<{ target?: string; host?: string }> = [];
    const proxy = http.createServer();
    proxy.on("connect", (req, client, head) => {
      tunnels.push({ target: req.url, host: req.headers.host });
      if (!authorities.includes(req.url ?? "")) { client.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
      // The proxy records the public authority but opens its only upstream connection on loopback.
      const upstream = net.connect(tlsPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy()).once("close", () => upstream.destroy());
    });
    setProxyEnvironment(await listen(proxy));
    const target = post(`https://${hostname}:${externalPort}/send?test=1`);
    for (const address of [publicV4, publicV6]) {
      const lookup = vi.fn().mockResolvedValueOnce([record(address)]).mockResolvedValue([record("169.254.169.254")]);
      const send = createPushOutboundRequester(options({ lookup, tlsOptions: { ca: identity.cert } }));
      expect(await send(target)).toMatchObject({ ok: true, status: 200, bodyText: "ok" });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(hostname, { all: true, verbatim: true });
    }
    expect(tunnels).toEqual(authorities.map(authority => ({ target: authority, host: authority })));
    expect(deliveries).toEqual(Array(2).fill({ sni: hostname, host: `${hostname}:${externalPort}`, path: "/send?test=1" }));
  });

  it("bounds the CONNECT handshake and closes a stalled proxy socket", async () => {
    const connected = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const proxy = http.createServer();
    proxy.on("connect", (_req, socket) => {
      connected.resolve();
      socket.once("close", () => disconnected.resolve());
      socket.once("end", () => socket.end());
      socket.resume();
    });
    setProxyEnvironment(await listen(proxy));
    const send = createPushOutboundRequester(options({ lookup: async () => [record(publicV4)] }));
    const pending = send(post(`https://${hostname}:9443/`, { timeoutMs: 750 }));
    await connected.promise;
    expect(await pending).toMatchObject({ ok: false, code: "timeout" });
    await disconnected.promise;
  }, 5000);

  it("rejects every tested 3xx at the headers without following Location or waiting for the body", async () => {
    const seen: string[] = [];
    const port = await listen(http.createServer((req, res) => {
      seen.push(req.url!);
      if (req.url === "/next") { res.end("unexpected second request"); return; }
      res.writeHead(Number(req.url!.slice(1)), { location: "/next" });
      res.flushHeaders();
    }));
    const send = createPushOutboundRequester(options({ getForbiddenSelfPorts: () => new Set() }));
    const statuses = [300, 301, 302, 303, 304, 307, 308, 399];
    for (const status of statuses) {
      expect(await send(post(`http://127.0.0.1:${port}/${status}`))).toMatchObject({ ...blocked, status });
    }
    expect(seen).toEqual(statuses.map(status => `/${status}`));
  });

  it("enforces 64 KiB for chunked bodies and honors a smaller byte budget for UTF-8", async () => {
    const cap = 64 * 1024;
    const port = await listen(http.createServer((req, res) => {
      if (req.url === "/utf8") { res.end("通知"); return; }
      res.write(Buffer.alloc(cap / 2, 97));
      res.end(Buffer.alloc(cap / 2 + (req.url === "/over" ? 1 : 0), 97));
    }));
    const send = createPushOutboundRequester(options({ getForbiddenSelfPorts: () => new Set() }));
    const origin = `http://127.0.0.1:${port}`;
    const exact = await send(post(origin + "/exact"));
    expect(exact.ok).toBe(true);
    if (exact.ok) expect(Buffer.byteLength(exact.bodyText)).toBe(cap);
    expect(await send(post(origin + "/over"))).toMatchObject({ ok: false, code: "transport_error" });
    expect(await send(post(origin + "/over", { maxResponseBytes: cap * 2 }))).toMatchObject({ ok: false, code: "transport_error" });
    expect(await send(post(origin + "/utf8", { maxResponseBytes: 6 }))).toMatchObject({ ok: true, bodyText: "通知" });
    expect(await send(post(origin + "/utf8", { maxResponseBytes: 5 }))).toMatchObject({ ok: false, code: "transport_error" });
  });

  it("bounds a response that stalls after delivering headers and releases its socket", async () => {
    const closed = Promise.withResolvers<void>();
    const port = await listen(http.createServer((_req, res) => {
      res.once("close", () => closed.resolve());
      res.write("partial");
    }));
    const send = createPushOutboundRequester(options({ getForbiddenSelfPorts: () => new Set() }));
    expect(await send(post(`http://127.0.0.1:${port}/`, { timeoutMs: 500 }))).toMatchObject({ ok: false, code: "timeout" });
    await closed.promise;
  }, 5000);

  it("returns provider HTTP status without passing the error body back to the caller", async () => {
    const port = await listen(http.createServer((_req, res) => { res.writeHead(403).end("private-response-fixture"); }));
    const send = createPushOutboundRequester(options({ getForbiddenSelfPorts: () => new Set() }));
    const reply = await send(post(`http://127.0.0.1:${port}/`));
    expect(reply).toMatchObject({ ok: false, code: "http_error", status: 403 });
    expect(JSON.stringify(reply)).not.toContain("private-response-fixture");
  });
});
