import http from "node:http";
import { inspect } from "node:util";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPinnedXunjiAgent, isBlockedIpAddress, parseXunjiDayResponse, resolveAndPinXunjiHost, validateXunjiBaseUrl,
  XUNJI_API_PATH, XUNJI_DEFAULT_BASE_URL, XUNJI_DEFAULT_ENDPOINT, XUNJI_SCHEMA_VERSION, XUNJI_VAULT_REF,
  XunjiConnector, XunjiConnectorError,
  type XunjiConnectorOptions, type XunjiSyncStateRecord, type XunjiSyncStorePort, type XunjiTransport, type XunjiVaultPort,
} from "../packages/hub/src/connectors/xunji-connector.js";

const key = "xjllm_" + "synthetic-test-credential-1234";
const canary = "fixture-private-value-must-stay-out-of-diagnostics";
const publicIp = { address: "93.184.216.34", family: 4 as const };
const midday = Date.UTC(2026, 2, 2, 12);
const day = (offset = 0) => new Date(midday + offset * 86_400_000).toISOString().slice(0, 10);
type Request = Parameters<XunjiTransport>[0];
type Commit = Parameters<XunjiSyncStorePort["commitSessions"]>[0];
const json = (payload: unknown, status = 200) => ({ status, body: JSON.stringify(payload) });
const success = () => json({ trains: [] });
const requestDate = (request: Request): string => JSON.parse(request.body).date;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const connectors: XunjiConnector[] = [];
afterEach(async () => {
  for (const connector of connectors.splice(0)) await connector.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture(options: Partial<XunjiConnectorOptions> = {}) {
  const clock = { ms: midday };
  const gates = { write: true, health: true, workouts: true, epoch: 7 };
  const entries = new Map<string, Record<string, string>>();
  const storeData = { state: undefined as XunjiSyncStateRecord | undefined, accept: true };
  const states: XunjiSyncStateRecord[] = [], commits: Commit[] = [], requests: Request[] = [], starts: number[] = [];
  const vault = {
    get: vi.fn(async (ref: string) => structuredClone(entries.get(ref))),
    set: vi.fn(async (ref: string, fields: Record<string, string>) => { entries.set(ref, structuredClone(fields)); }),
    delete: vi.fn(async (ref: string) => { entries.delete(ref); }),
  } satisfies XunjiVaultPort;
  const store = {
    readSyncState: vi.fn<XunjiSyncStorePort["readSyncState"]>(() => structuredClone(storeData.state)),
    writeSyncState: vi.fn<XunjiSyncStorePort["writeSyncState"]>((state) => {
      storeData.state = structuredClone(state);
      states.push(structuredClone(state));
    }),
    commitSessions: vi.fn((input: Commit) => {
      if (storeData.accept) commits.push(structuredClone(input));
      return { committed: storeData.accept, sessionCount: storeData.accept ? input.sessions.length : 0 };
    }),
  } satisfies XunjiSyncStorePort;
  const reply = { send: (async () => success()) as XunjiTransport };
  const dnsLookup = vi.fn(async () => publicIp);
  const rememberSecrets = vi.fn<(values: readonly string[]) => void>();
  const sleep = vi.fn(async (ms: number) => { clock.ms += ms; });
  const connector = new XunjiConnector({
    vault, store, canWrite: () => gates.write, isEnabled: () => gates.health, isWorkoutsAllowed: () => gates.workouts,
    getClearEpoch: () => gates.epoch, sourceTimezone: "UTC", now: () => clock.ms, sleep, random: () => 0.5,
    rememberSecrets, dnsLookup, backfillDays: 1, minRequestIntervalMs: 0,
    transport: async (request) => {
      requests.push(request);
      starts.push(clock.ms);
      return reply.send(request);
    },
    ...options,
  });
  connectors.push(connector);
  const configure = () => connector.configureAndValidate({ apiKey: key });
  return { connector, clock, gates, vault, entries, store, storeData, states, commits, reply, requests, starts,
    dnsLookup, sleep, rememberSecrets, configure };
}

function expectSafe(value: unknown, secret = key) {
  const text = inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null, customInspect: false });
  expect([secret, "xjllm_", canary].some((fragment) => text.includes(fragment))).toBe(false);
}

describe("Xunji candidate contract and credentials", () => {
  it("probes today, saves the bound key and returns while the 29 historical dates backfill", async () => {
    const f = fixture({ backfillDays: undefined });
    const history = deferred<void>();
    f.reply.send = async (request) => {
      if (requestDate(request) !== day()) await history.promise;
      else expect(f.rememberSecrets).toHaveBeenCalledWith([key]);
      return json({ trains: [{ id: requestDate(request), movements: [] }] });
    };
    const start = performance.now();
    const result = await f.configure();
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result).toMatchObject({ contractStatus: "candidate", authStatus: "ok", enabled: true });
    expect(f.commits).toHaveLength(1);
    expect(f.commits[0]).toMatchObject({ localDate: day(), isBackfill: false, expectedClearEpoch: 7 });
    expect(XUNJI_SCHEMA_VERSION).toBe("train_open_api_v2");
    expect(XUNJI_DEFAULT_BASE_URL).toBe("https://trains.xunjiapp.cn");
    expect(XUNJI_API_PATH).toBe("/api_trains_for_llm_v2");
    expect(XUNJI_DEFAULT_ENDPOINT).toBe(XUNJI_DEFAULT_BASE_URL + XUNJI_API_PATH);
    expect(XUNJI_VAULT_REF).toBe("health:xunji:default");
    expect(f.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: key, boundOrigin: XUNJI_DEFAULT_BASE_URL });
    expect(f.requests[0]!.url.href).toBe(XUNJI_DEFAULT_ENDPOINT);
    expect(f.requests[0]!.method).toBe("POST");
    expect(JSON.parse(f.requests[0]!.body)).toEqual({ schema_version: XUNJI_SCHEMA_VERSION, date: day() });
    history.resolve();
    await vi.waitFor(() => expect(f.commits).toHaveLength(30));
    expect(f.commits.map((row) => row.localDate)).toEqual(Array.from({ length: 30 }, (_, i) => day(-i)));
    expect(f.commits.slice(1).every((row) => row.isBackfill && row.expectedClearEpoch === 7)).toBe(true);
    expect(f.connector.getStatus().lastSyncedDate).toBe(day());
    f.rememberSecrets.mockClear();
    await f.connector.syncNow();
    expect(f.rememberSecrets).toHaveBeenCalledWith([key]);
    expectSafe(f.states);
  });

  it.each([
    ["authorization", json({ detail: canary }, 403), "xunji_auth_failed"],
    ["retryable server failure", json({ detail: canary }, 503), "xunji_http_error"],
    ["unrecognized 200 response", json({ unexpected: canary }), "xunji_parse_error"],
    ["invalid JSON", { status: 200, body: canary }, "xunji_parse_error"],
  ] as const)("leaves the vault and history untouched after a failed probe (%s)", async (_name, response, code) => {
    const f = fixture({ backfillDays: 30 });
    f.reply.send = async () => response;
    await expect(f.configure()).rejects.toMatchObject({ code });
    expect(f.requests).toHaveLength(1);
    expect(f.sleep).not.toHaveBeenCalled();
    expect(f.vault.set).not.toHaveBeenCalled();
    expect(f.commits).toEqual([]);
    expect(f.connector.getStatus().backfillRunning).toBe(false);
    expectSafe(f.states);
  });

  it("refuses to reuse a key when only the origin changes, including on disable", async () => {
    for (const enabled of [true, false]) {
      const f = fixture();
      await f.configure();
      await expect(f.connector.configureAndValidate({ baseUrl: "https://other.example", enabled }))
        .rejects.toMatchObject({ code: "xunji_origin_mismatch" });
      expect(f.requests).toHaveLength(1);
      expect(f.connector.getStatus().authStatus).toBe("origin_mismatch");
      expect(f.storeData.state?.config?.authStatus).toBe("origin_mismatch");
      expect(f.entries.get(XUNJI_VAULT_REF)?.boundOrigin).toBe(XUNJI_DEFAULT_BASE_URL);
    }
  });

  it("checks the current configured origin against the vault before sync, including after store tampering", async () => {
    const f = fixture();
    await f.configure();
    f.storeData.state!.config!.baseUrl = "https://other.example/prefix";
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_origin_mismatch" });
    expect(f.requests).toHaveLength(1);
    expect(f.connector.getStatus().authStatus).toBe("origin_mismatch");
    expect(await f.connector.syncDateOnDemand(day(-2), { force: true })).toMatchObject({ ok: false, skipped: true });
  });

  it("rotates to a new origin only after validating the newly supplied key", async () => {
    const f = fixture();
    const baseUrl = "https://new-proxy.example/path";
    const replacement = "synthetic-replacement";
    await f.configure();
    f.reply.send = async () => json({ error: canary }, 403);
    await expect(f.connector.configureAndValidate({ apiKey: replacement, baseUrl })).rejects.toMatchObject({ code: "xunji_auth_failed" });
    expect(f.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: key, boundOrigin: XUNJI_DEFAULT_BASE_URL });
    expect(f.commits).toHaveLength(1);
    f.reply.send = async () => success();
    await f.connector.configureAndValidate({ apiKey: replacement, baseUrl });
    expect(f.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: replacement, boundOrigin: new URL(baseUrl).origin });
    expect(f.requests.slice(1).map((r) => r.url.href)).toEqual([baseUrl + XUNJI_API_PATH, baseUrl + XUNJI_API_PATH]);
    expect(f.requests.slice(1).every((r) => r.headers.Authorization === `Bearer ${replacement}`)).toBe(true);
  });

  it("does not commit the replacement probe when the vault rejects the credential write", async () => {
    const f = fixture();
    await f.configure();
    f.store.commitSessions.mockClear();
    f.vault.set.mockRejectedValueOnce(new Error(canary));
    await expect(f.connector.configureAndValidate({ apiKey: "fixture-replacement", baseUrl: "https://new.example" }))
      .rejects.toBeInstanceOf(XunjiConnectorError);
    expect(f.store.commitSessions).not.toHaveBeenCalled();
    expect(f.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: key, boundOrigin: XUNJI_DEFAULT_BASE_URL });
    expect(f.storeData.state?.boundOrigin).toBe(XUNJI_DEFAULT_BASE_URL);
    expectSafe(f.states);
  });

  it("restores the previous bound credential if the training transaction fails during replacement", async () => {
    const f = fixture();
    await f.configure();
    f.clock.ms += 86_400_000;
    f.store.commitSessions.mockImplementationOnce(() => { throw new Error(canary); });
    await expect(f.connector.configureAndValidate({ apiKey: "fixture-replacement", baseUrl: "https://new.example" }))
      .rejects.toBeInstanceOf(XunjiConnectorError);
    expect(f.store.commitSessions).toHaveBeenCalledTimes(2);
    expect(f.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: key, boundOrigin: XUNJI_DEFAULT_BASE_URL });
    expect(f.storeData.state).toMatchObject({ boundOrigin: XUNJI_DEFAULT_BASE_URL, lastSyncedDate: day() });
    await f.connector.syncNow();
    expect(f.requests.at(-1)!.headers.Authorization === `Bearer ${key}`).toBe(true);
    expect(f.requests.at(-1)!.url.origin).toBe(XUNJI_DEFAULT_BASE_URL);
  });

  it("loads an older single-payload vault entry, registers the key, and keeps the origin bound", async () => {
    const f = fixture();
    await f.configure();
    f.entries.set(XUNJI_VAULT_REF, { payload: JSON.stringify({ apiKey: key, boundOrigin: XUNJI_DEFAULT_BASE_URL }) });
    f.rememberSecrets.mockClear();
    await f.connector.syncDateOnDemand(day(-3));
    expect(f.rememberSecrets).toHaveBeenCalledWith([key]);
    expect(f.requests.at(-1)!.headers.Authorization === `Bearer ${key}`).toBe(true);
    f.entries.set(XUNJI_VAULT_REF, { payload: JSON.stringify({ apiKey: key, boundOrigin: "https://other.example" }) });
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_origin_mismatch" });
    expect(f.requests).toHaveLength(2);
  });

  it("selects today in the configured source timezone near the UTC date boundary", async () => {
    const f = fixture({ sourceTimezone: "America/Los_Angeles" });
    f.clock.ms = Date.UTC(2026, 2, 2, 23, 45);
    await f.connector.configureAndValidate({ apiKey: key, timezone: "Asia/Shanghai" });
    expect(f.requests.map(requestDate)).toEqual([day(1)]);
    expect(f.commits[0]!.localDate).toBe(day(1));
  });
});

describe("Xunji destination and socket pinning", () => {
  it("normalizes custom path prefixes and rejects credentials, hashes, queries and insecure schemes", () => {
    const origin = "https://proxy.example";
    for (const raw of [origin + "/tenant/", origin + "/tenant" + XUNJI_API_PATH]) {
      const url = validateXunjiBaseUrl(raw);
      expect(url.origin).toBe(origin);
      expect(url.endpointUrl.href).toBe(origin + "/tenant" + XUNJI_API_PATH);
    }
    for (const raw of ["broken", "file:///tmp/mock", "http://example.com", "https://user:pass@example.com",
      origin + "/?a=b", origin + "/#a"]) {
      expect(() => validateXunjiBaseUrl(raw)).toThrowError(expect.objectContaining({ code: "xunji_invalid_url" }));
    }
    expect(() => validateXunjiBaseUrl("ftp://example.com", { allowInsecureHttpForTest: true })).toThrow();
    expect(() => validateXunjiBaseUrl("http://localhost", { allowInsecureHttpForTest: JSON.parse('"false"') })).toThrow();
  });

  it("blocks private, mapped, multicast and reserved results, including a mixed DNS answer", async () => {
    const blocked = [
      "0.0.0.0", "0.2.3.4", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.3.2.1", "169.254.169.254",
      "172.16.0.1", "172.31.255.255", "192.168.4.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "::5", "::7f00:1", "fc00::1", "fd00::1", "fe80::1", "febf::1", "fe80::1%en0", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:93.184.216.34",
      "0:0:0:0:0:ffff:c0a8:101", "64:ff9b::a9fe:a9fe", "64:ff9b::10.0.0.1",
    ];
    const unused = vi.fn(async () => publicIp);
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), ip).toBe(true);
      await expect(resolveAndPinXunjiHost(ip, unused)).rejects.toMatchObject({ code: "xunji_ssrf_blocked" });
    }
    for (const host of ["LOCALHOST", "host.localhost", "service.local", "gateway.internal", "host.local."]) {
      await expect(resolveAndPinXunjiHost(host, unused)).rejects.toMatchObject({ code: "xunji_ssrf_blocked" });
    }
    expect(unused).not.toHaveBeenCalled();
    await expect(resolveAndPinXunjiHost("127.0.0.1", unused, { allowPrivateIpForTest: JSON.parse('"false"') }))
      .rejects.toMatchObject({ code: "xunji_ssrf_blocked" });
    for (const safe of [publicIp.address, "100.63.255.255", "172.32.0.1", "2001:4860:4860::8888", "64:ff9b::5db8:d822"]) {
      expect(isBlockedIpAddress(safe), safe).toBe(false);
    }
    const f = fixture({ dnsLookup: async () => [publicIp, { address: "::1", family: 6 }] });
    await expect(f.configure()).rejects.toMatchObject({ code: "xunji_ssrf_blocked" });
    expect(f.requests).toHaveLength(0);
    await expect(resolveAndPinXunjiHost("public.example", async () => [])).rejects.toMatchObject({ code: "xunji_ssrf_blocked" });
  });

  it("pins a single DNS answer into both Node lookup signatures and retains TLS SNI", async () => {
    const hostname = "fitness.example";
    const dns = vi.fn().mockResolvedValueOnce([publicIp]).mockResolvedValue({ address: "127.0.0.1", family: 4 });
    const pinned = await resolveAndPinXunjiHost(hostname, dns);
    const agent = createPinnedXunjiAgent(pinned, hostname);
    try {
      expect(agent.options.servername).toBe(hostname);
      const lookup = agent.options.lookup!;
      for (const all of [false, true]) {
        const result = await new Promise<unknown>((resolve, reject) => {
          lookup(hostname, { all }, (error: Error | null, address: unknown, family?: number) => {
            if (error) reject(error);
            else resolve(all ? address : { address, family });
          });
        });
        expect(result).toEqual(all ? [publicIp] : publicIp);
      }
      expect(dns).toHaveBeenCalledTimes(1);
    } finally { agent.destroy(); }
  });
});

async function withServer(
  handler: http.RequestListener,
  check: (baseUrl: string) => Promise<void>,
) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback TCP listener");
    await check(`http://xunji-fixture.invalid:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
}

function socketFixture(options: Partial<XunjiConnectorOptions> = {}) {
  const dns = vi.fn(async () => ({ address: "127.0.0.1", family: 4 as const }));
  const f = fixture({ transport: undefined, allowInsecureHttpForTest: true, allowPrivateIpForTest: true,
    dnsLookup: dns, ...options });
  return { ...f, dns };
}

describe("Xunji real HTTP transport", () => {
  it("connects to the pinned socket, retains Host, and sends the credential in the Bearer header alone", async () => {
    const received: { url?: string; method?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
    await withServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      received.push({ url: req.url, method: req.method, headers: req.headers, body });
      res.end('{"trains":[]}');
    }, async (baseUrl) => {
      const f = socketFixture();
      await f.connector.configureAndValidate({ baseUrl: baseUrl + "/proxy", apiKey: key });
      expect(received).toHaveLength(1);
      const { url, method, headers, body } = received[0]!;
      expect([url, method]).toEqual(["/proxy" + XUNJI_API_PATH, "POST"]);
      expect(headers.host).toBe(new URL(baseUrl).host);
      expect(headers.authorization === `Bearer ${key}`).toBe(true);
      expect(Object.entries(headers).filter(([, value]) => String(value).includes(key)).map(([name]) => name))
        .toEqual(["authorization"]);
      expect(headers).not.toHaveProperty("x-api-key");
      expect(headers).toMatchObject({ "content-type": "application/json", accept: "application/json", "accept-encoding": "identity" });
      expect(JSON.parse(body)).toEqual({ schema_version: XUNJI_SCHEMA_VERSION, date: day() });
      expect(f.dns).toHaveBeenCalledTimes(1);
      expect(f.dns).toHaveBeenCalledWith("xunji-fixture.invalid");
    });
  });

  it("rejects response redirects without connecting to the redirect target", async () => {
    const paths: string[] = [];
    await withServer((req, res) => {
      paths.push(req.url!);
      if (req.url === XUNJI_API_PATH) res.writeHead(302, { location: "/redirect-target" });
      res.end();
    }, async (baseUrl) => {
      const f = socketFixture();
      await expect(f.connector.configureAndValidate({ baseUrl, apiKey: key }))
        .rejects.toMatchObject({ code: "xunji_redirect_blocked" });
      expect(paths).toEqual([XUNJI_API_PATH]);
      expect(f.entries.size).toBe(0);
    });
  });

  it.each([
    ["identity", (data: Buffer) => data], ["gzip", gzipSync], ["deflate", deflateSync], ["br", brotliCompressSync],
  ] as const)("decodes %s and rejects an oversized decoded stream before the response ends", async (encoding, encode) => {
    const limit = 512;
    let large = false;
    const valid = Buffer.from('{"trains":[]}');
    const oversize = encode(Buffer.concat([Buffer.alloc(8192, " "), valid]));
    if (encoding !== "identity") expect(oversize.length).toBeLessThan(limit);
    await withServer((_req, res) => {
      res.setHeader("content-encoding", encoding);
      if (!large) return void res.end(encode(valid));
      res.write(oversize.subarray(0, Math.floor(oversize.length / 2)));
      res.write(oversize.subarray(Math.floor(oversize.length / 2)));
      // Deliberately leave the response open. A post-download cap would time out here.
    }, async (baseUrl) => {
      const f = socketFixture({ maxResponseBytes: limit, requestTimeoutMs: 1_000 });
      await f.connector.configureAndValidate({ baseUrl, apiKey: key });
      large = true;
      await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_response_too_large" });
      expect(f.commits).toHaveLength(1);
    });
  });

  it("enforces the total deadline during a trickle response and closes the timed-out socket", async () => {
    let closed = false, writes = 0;
    await withServer((_req, res) => {
      res.write(" ");
      const timer = setInterval(() => { writes++; res.write(" "); }, 8);
      res.on("close", () => { clearInterval(timer); closed = true; });
    }, async (baseUrl) => {
      const f = socketFixture({ requestTimeoutMs: 300, connectTimeoutMs: 1_000 });
      await expect(f.connector.configureAndValidate({ baseUrl, apiKey: key }))
        .rejects.toMatchObject({ code: "xunji_timeout" });
      await vi.waitFor(() => expect(closed).toBe(true));
      expect(writes).toBeGreaterThan(0);
      expect(f.vault.set).not.toHaveBeenCalled();
    });
  });

  it("accepts exactly 2 MiB and stops at the first byte over the default response limit", async () => {
    const empty = '{"trains":[]}';
    let size = 2 * 1024 * 1024;
    await withServer((_req, res) => res.end(empty.padEnd(size, " ")), async (baseUrl) => {
      const f = socketFixture();
      await f.connector.configureAndValidate({ baseUrl, apiKey: key });
      size++;
      await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_response_too_large" });
      expect(f.commits).toHaveLength(1);
    });
  });
});

describe("Xunji pacing and upstream failures", () => {
  it("shares the default one-second pace across probe, backfill, timer, manual and on-demand sync", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const pollIntervalMs = 30 * 60_000;
    const f = fixture({ backfillDays: 4, minRequestIntervalMs: undefined, pollIntervalMs });
    await f.connector.start();
    await f.configure();
    await Promise.all([f.connector.syncNow(), f.connector.syncDateOnDemand(day(-5)), f.connector.syncDateOnDemand(day(-6))]);
    await vi.advanceTimersByTimeAsync(pollIntervalMs);
    await vi.waitFor(() => expect(f.commits).toHaveLength(8));
    expect(f.commits.filter((row) => row.isBackfill)).toHaveLength(3);
    for (let i = 1; i < f.starts.length; i++) expect(f.starts[i]! - f.starts[i - 1]!).toBeGreaterThanOrEqual(1_000);
  });

  it("charges the probe and manual sync to a shared daily budget and reopens after midnight", async () => {
    const f = fixture({ dailyRequestBudget: 2 });
    await f.configure();
    await f.connector.syncNow();
    await expect(f.connector.syncDateOnDemand(day(-2))).rejects.toMatchObject({ code: "xunji_daily_budget_exhausted" });
    expect(f.requests).toHaveLength(2);
    f.clock.ms += 86_400_000;
    await f.connector.syncNow();
    expect(f.requests.map(requestDate)).toEqual([day(), day(), day(1)]);
  });

  it("keeps cooldowns and daily budgets with the key across rotation, including when returning to the old key", async () => {
    const f = fixture({ dailyRequestBudget: 3 });
    const second = "separate-synthetic-credential";
    await f.configure();
    f.reply.send = async () => ({ status: 429, headers: { "retry-after": "10" }, body: "" });
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_rate_limited" });
    f.reply.send = async () => success();
    await f.connector.configureAndValidate({ apiKey: second });
    await f.connector.syncNow();
    await expect(f.configure()).rejects.toMatchObject({ code: "xunji_rate_limited" });
    expect(f.requests).toHaveLength(4);
    f.clock.ms += 10_000;
    await f.configure();
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_daily_budget_exhausted" });
    await f.connector.configureAndValidate({ apiKey: second });
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_daily_budget_exhausted" });
    expect(f.requests).toHaveLength(6);
  });

  it.each([
    ["4", 4_000], [new Date(midday + 12_000).toUTCString(), 12_000], ["1800", 900_000], ["0", 1_000],
  ] as const)("honors bounded Retry-After %s across callers", async (retryAfter, delay) => {
    const f = fixture();
    await f.configure();
    f.reply.send = async () => ({ status: 429, headers: { "retry-after": retryAfter }, body: canary });
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_rate_limited", retryAfterMs: delay });
    expect(f.connector.getStatus().rateLimitedUntil).toBe(midday + delay);
    f.clock.ms += delay - 1;
    await expect(f.connector.syncDateOnDemand(day(-1))).rejects.toMatchObject({ code: "xunji_rate_limited" });
    expect(f.requests).toHaveLength(2);
    f.reply.send = async () => success();
    f.clock.ms++;
    await f.connector.syncNow();
    expect(f.requests).toHaveLength(3);
  });

  it("reports the upstream 429 cooldown on an unforced repeat within the per-date throttle", async () => {
    const f = fixture();
    await f.configure();
    f.reply.send = async () => ({ status: 429, headers: { "retry-after": "30" }, body: "" });
    for (let i = 0; i < 2; i++) {
      await expect(f.connector.syncDateOnDemand(day(-2))).rejects.toMatchObject({ code: "xunji_rate_limited", retryAfterMs: 30_000 });
    }
    expect(f.requests.map(requestDate)).toEqual([day(), day(-2)]);
  });

  it("waits for exponential jittered retries on upstream and transient network failures", async () => {
    const f = fixture({ maxRetries: 2, random: () => 0.5, retryBaseDelayMs: 1_000 });
    await f.configure();
    f.reply.send = vi.fn<XunjiTransport>()
      .mockResolvedValueOnce(json({ message: canary }, 503))
      .mockRejectedValueOnce(Object.assign(new Error(canary), { code: "ECONNRESET" }))
      .mockResolvedValueOnce(success());
    await f.connector.syncNow();
    expect(f.starts).toEqual([midday, midday, midday + 750, midday + 2_250]);
    expect(f.commits).toHaveLength(2);
    expectSafe(f.states);
  });

  it("retries the originally requested day when backoff crosses source midnight", async () => {
    const f = fixture({ sourceTimezone: "Asia/Shanghai", maxRetries: 1 });
    await f.configure();
    const midnight = Date.UTC(2026, 2, 2, 16);
    f.clock.ms = midnight - 250;
    f.reply.send = vi.fn<XunjiTransport>().mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(success());
    await f.connector.syncNow();
    expect(f.starts.slice(1)).toEqual([midnight - 250, midnight + 500]);
    expect(f.requests.map(requestDate)).toEqual([day(), day(), day()]);
    expect(f.commits.map((entry) => entry.localDate)).toEqual([day(), day()]);
    expect(f.storeData.state?.lastSyncedDate).toBe(day());
  });

  it("defers the rest of the backfill after 429 and shares its cooldown with foreground requests", async () => {
    const f = fixture({ backfillDays: 10 });
    const limited = deferred<void>();
    f.reply.send = async (req) => {
      if (requestDate(req) === day()) return success();
      limited.resolve();
      return { status: 429, headers: { "retry-after": "300" }, body: "" };
    };
    await f.configure();
    await limited.promise;
    await vi.waitFor(() => expect(f.connector.getStatus().rateLimitedUntil).toBe(midday + 300_000));
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_rate_limited" });
    expect(f.requests.map(requestDate)).toEqual([day(), day(-1)]);
    expect(f.commits.map((c) => c.localDate)).toEqual([day()]);
  });

  it("opens the breaker on the third 401/403, cancels backfill, silences ticks, and recovers on validation", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const sleeping = deferred<AbortSignal>(), released = deferred<void>();
    const f = fixture({
      pollIntervalMs: 300_000, backfillDays: 3, maxRetries: 1,
      sleep: async (_ms, signal) => {
        sleeping.resolve(signal!);
        await Promise.race([released.promise, new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener("abort", () => resolve(), { once: true });
        })]);
      },
    });
    await f.connector.start();
    let rejected = 0;
    f.reply.send = async (req) => {
      if (requestDate(req) === day(-1)) return json({}, 503);
      if (requestDate(req) === day(-5)) return json({ error: canary }, rejected++ % 2 === 0 ? 401 : 403);
      return success();
    };
    await f.configure();
    const signal = await sleeping.promise;
    try {
      for (let i = 1; i <= 3; i++) {
        await expect(f.connector.syncDateOnDemand(day(-5), { force: true })).rejects.toMatchObject({ code: "xunji_auth_failed" });
        expect(f.storeData.state?.consecutiveAuthFails).toBe(i);
        if (i < 3) expect(f.connector.getStatus().authStatus).toBe("ok");
      }
      expect(signal.aborted).toBe(true);
      expect(f.connector.getStatus()).toMatchObject({ authStatus: "reauth_required", lastError: expect.any(String) });
      const calls = f.requests.length;
      await vi.advanceTimersByTimeAsync(900_000);
      expect(await f.connector.syncDateOnDemand(day(-2), { force: true })).toMatchObject({ ok: false, skipped: true });
      expect(f.requests).toHaveLength(calls);
      f.reply.send = async () => success();
      const newKey = "another-synthetic-fixture";
      await f.connector.configureAndValidate({ apiKey: newKey });
      await vi.waitFor(() => expect(f.connector.getStatus().backfillRunning).toBe(false));
      expect(f.storeData.state).toMatchObject({ consecutiveAuthFails: 0, config: { authStatus: "ok" } });
      expect(f.entries.get(XUNJI_VAULT_REF)?.apiKey === newKey).toBe(true);
      const recovered = f.requests.length;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(f.requests.length).toBeGreaterThan(recovered);
    } finally { released.resolve(); }
  });

  it("counts only consecutive authorization failures", async () => {
    const f = fixture();
    await f.configure();
    f.reply.send = async () => json({}, 401);
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_auth_failed" });
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_auth_failed" });
    f.reply.send = async () => success();
    await f.connector.syncNow();
    expect(f.storeData.state).toMatchObject({ consecutiveAuthFails: 0, config: { authStatus: "ok" } });
    f.reply.send = async () => json({}, 403);
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_auth_failed" });
    expect(f.storeData.state?.consecutiveAuthFails).toBe(1);
    f.reply.send = async () => success();
    f.storeData.accept = false;
    await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_aborted" });
    expect(f.storeData.state?.consecutiveAuthFails).toBe(0);
  });
});

describe("Xunji lifecycle, permissions and cursors", () => {
  it("starts a single functioning timer when configuration and startup overlap", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = fixture({ pollIntervalMs: 300_000 });
    const start = f.connector.start(), configure = f.configure();
    await Promise.all([start, configure]);
    expect(vi.getTimerCount()).toBe(1);
    await Promise.all([f.connector.start(), f.connector.start()]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.requests.map(requestDate)).toEqual([day(), day()]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.requests).toHaveLength(3);
  });

  it("stops a pending startup before it can install a timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = fixture({ pollIntervalMs: 300_000 });
    await f.configure();
    const reading = deferred<void>(), release = deferred<void>();
    f.store.readSyncState.mockImplementationOnce(async () => {
      reading.resolve(); await release.promise;
      return structuredClone(f.storeData.state);
    });
    const starting = f.connector.start();
    await reading.promise;
    const stopping = f.connector.stop();
    release.resolve();
    await Promise.all([starting, stopping]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.requests).toHaveLength(1);
  });

  it("preserves the stored state when reading it fails before sync", async () => {
    const f = fixture();
    await f.configure();
    const saved = structuredClone(f.storeData.state);
    f.store.writeSyncState.mockClear();
    f.store.readSyncState.mockImplementationOnce(() => { throw new Error(canary); });
    await expect(f.connector.syncNow()).rejects.toBeInstanceOf(XunjiConnectorError);
    expect(f.store.writeSyncState).not.toHaveBeenCalled();
    expect(f.storeData.state).toEqual(saved);
    expect(f.requests).toHaveLength(1);
  });

  it("throttles a date for sixty seconds, shares throttle state across overlaps, and honors force", async () => {
    const f = fixture();
    await f.configure();
    const when = day(-3);
    const simultaneous = await Promise.all([f.connector.syncDateOnDemand(when), f.connector.syncDateOnDemand(when)]);
    expect(simultaneous.filter((r) => r.ok)).toHaveLength(1);
    expect(simultaneous).toContainEqual(expect.objectContaining({ ok: false, skipped: true, reason: expect.any(String) }));
    expect((await f.connector.syncDateOnDemand(day(-2))).ok).toBe(true);
    f.clock.ms += 59_999;
    expect(await f.connector.syncDateOnDemand(when)).toMatchObject({ ok: false, skipped: true });
    f.clock.ms++;
    expect((await f.connector.syncDateOnDemand(when)).ok).toBe(true);
    expect((await f.connector.syncDateOnDemand(when, { force: true })).ok).toBe(true);
    for (const invalid of ["bad", "2026-3-01", "2026-02-30", "2026-13-01"]) {
      await expect(f.connector.syncDateOnDemand(invalid, { force: true })).rejects.toBeInstanceOf(XunjiConnectorError);
    }
    expect(f.requests.map(requestDate)).toEqual([day(), when, day(-2), when, when]);
  });

  it.each(["standby", "health disabled", "connector disabled", "workouts disallowed"] as const)(
    "observes the %s gate on startup, periodic ticks and forced single-day sync", async (gate) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const f = fixture({ pollIntervalMs: 5_000 });
      f.entries.set(XUNJI_VAULT_REF, { apiKey: key, boundOrigin: XUNJI_DEFAULT_BASE_URL });
      f.storeData.state = {
        enabled: gate !== "connector disabled", vaultRef: XUNJI_VAULT_REF, boundOrigin: XUNJI_DEFAULT_BASE_URL,
        config: { baseUrl: XUNJI_DEFAULT_BASE_URL, timezone: "UTC", authStatus: "ok" },
        consecutiveAuthFails: 0, schemaDriftCount: 0, schemaDriftKeys: {},
      };
      f.gates.write = gate !== "standby";
      f.gates.health = gate !== "health disabled";
      f.gates.workouts = gate !== "workouts disallowed";
      await f.connector.start();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await f.connector.syncDateOnDemand(day(-1), { force: true }))
        .toMatchObject({ ok: false, skipped: true, reason: expect.any(String) });
      expect(f.requests).toHaveLength(0);
      expect(f.commits).toHaveLength(0);
      if (gate === "standby") {
        await expect(f.configure()).rejects.toMatchObject({ code: "xunji_read_only" });
        expect(f.states).toHaveLength(0);
      }
    });

  it("keeps the last durable cursor when parsing fails or the training store declines the transaction", async () => {
    const f = fixture();
    await f.configure();
    const initial = f.connector.getStatus();
    f.clock.ms += 86_400_000;
    for (const payload of [{ missing: [] }, { code: 500, trains: [] }, { trains: [{ id: "ok", movements: [] }, null] }]) {
      f.reply.send = async () => json(payload);
      await expect(f.connector.syncNow()).rejects.toMatchObject({ code: "xunji_parse_error" });
      expect(f.store.commitSessions).toHaveBeenCalledTimes(1);
      expect(f.connector.getStatus().lastSyncedDate).toBe(initial.lastSyncedDate);
      expect(f.storeData.state!.lastSyncAt).toBe(initial.lastSyncAt);
    }
    f.storeData.accept = false;
    f.reply.send = async () => success();
    await expect(f.connector.syncNow()).rejects.toBeInstanceOf(XunjiConnectorError);
    expect(f.store.commitSessions).toHaveBeenCalledTimes(2);
    expect(f.storeData.state!.lastSyncedDate).toBe(initial.lastSyncedDate);
    expect(f.storeData.state!.lastSyncAt).toBe(initial.lastSyncAt);
  });

  it("immediately cancels pre-clear backfill, resets cursors and throttles, and ignores a late transport response", async () => {
    const f = fixture({ backfillDays: 2 });
    const payload = { trains: [{ id: "one", extra_flag: canary, movements: [] }] };
    f.reply.send = async () => json(payload);
    await f.configure();
    await vi.waitFor(() => expect(f.connector.getStatus().backfillRunning).toBe(false));
    await f.connector.syncDateOnDemand(day(-3));
    expect(await f.connector.syncDateOnDemand(day(-3))).toMatchObject({ skipped: true });
    const entered = deferred<AbortSignal>(), release = deferred<void>();
    f.reply.send = async (req) => {
      if (requestDate(req) === day(-1)) { entered.resolve(req.signal); await release.promise; }
      return json(payload);
    };
    await f.configure();
    const signal = await entered.promise;
    const commitCalls = f.store.commitSessions.mock.calls.length;
    expect(f.connector.getStatus().schemaDriftCount).toBeGreaterThan(0);
    f.gates.epoch++;
    const clearing = f.connector.onClearAll(f.gates.epoch);
    try {
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      await clearing;
      expect(f.storeData.state?.schemaDriftKeys).toEqual({});
      expect(f.storeData.state?.schemaDriftCount).toBe(0);
      expect(f.storeData.state?.lastSyncedDate).toBeUndefined();
      expect(f.storeData.state?.lastSyncAt).toBeUndefined();
    } finally { release.resolve(); }
    await vi.waitFor(() => expect(f.connector.getStatus().backfillRunning).toBe(false));
    expect(f.store.commitSessions).toHaveBeenCalledTimes(commitCalls);
    expect((await f.connector.syncDateOnDemand(day(-3))).ok).toBe(true);
    expect(f.commits.at(-1)?.expectedClearEpoch).toBe(f.gates.epoch);
  });

  it("checks the external clear epoch again immediately before committing", async () => {
    const f = fixture();
    await f.configure();
    const entered = deferred<void>(), release = deferred<void>();
    f.reply.send = async () => { entered.resolve(); await release.promise; return success(); };
    const pending = f.connector.syncDateOnDemand(day(-5));
    await entered.promise;
    f.gates.epoch++;
    release.resolve();
    await Promise.allSettled([pending]);
    expect(f.store.commitSessions).toHaveBeenCalledTimes(1);
  });

  it.each(["disable", "disconnect"] as const)("cancels an active backfill and timer on %s", async (action) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = fixture({ backfillDays: 4, pollIntervalMs: 300_000 });
    const entered = deferred<AbortSignal>(), release = deferred<void>();
    f.reply.send = async (req) => {
      if (requestDate(req) !== day()) { entered.resolve(req.signal); await release.promise; }
      return success();
    };
    await f.connector.start();
    await f.configure();
    const signal = await entered.promise;
    const change = action === "disconnect" ? f.connector.disconnect() : f.connector.configureAndValidate({ enabled: false });
    try {
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      await change;
    } finally { release.resolve(); }
    await vi.advanceTimersByTimeAsync(900_000);
    expect(f.requests).toHaveLength(2);
    expect(f.commits).toHaveLength(1);
    expect(f.storeData.state!.enabled).toBe(false);
    if (action === "disconnect") {
      expect(f.vault.delete).toHaveBeenCalledWith(XUNJI_VAULT_REF);
      expect(f.entries.size).toBe(0);
      expect(f.connector.getStatus().authStatus).toBe("unconfigured");
      expect(f.storeData.state!.boundOrigin).toBeUndefined();
    }
  });
});

const parse = (payload: unknown, options: { sourceTimezone?: string; fallbackTimezone?: string } = {}) =>
  parseXunjiDayResponse(payload, { localDate: day(), ...options });
function parsed(payload: unknown, options?: { sourceTimezone?: string; fallbackTimezone?: string }) {
  const result = parse(payload, options);
  if (!result.ok) throw new Error("Expected a successful fixture parse");
  return result;
}

describe("Xunji schema mapping and safe diagnostics", () => {
  it("maps the candidate movement/set fields and preserves only scoped unknown key counts in diagnostics", () => {
    const { sessions, schemaDriftWarnings } = parsed({ trains: [{
      id: 142, date: day(), start_time: day() + "T10:00:00+08:00", end_time: day() + "T11:00:00+08:00",
      duration_sec: 3_600, title: "Training", notes: canary, rpe: 8, extra_flag: key,
      movements: [{ name: "Row", muscle_group: "back", equipment: "cable", laterality: "unilateral",
        superset_group: "A", notes: canary, new_feature: canary,
        sets: [
          { weight_kg: 20, reps: 12, set_type: "热身", tempo_code: canary, completed: true },
          { weight_lb: 100, count: 8, set_type: "正式", tempo_code: key, done: false, rpe: 8.5, rir: 1 },
          { weight: 40, weight_unit: "lb", type: "递减", duration_sec: 30, distance_m: 20 },
          { is_bodyweight: true, type: "力竭", finished: true, duration: 60, distance_km: 0.5 },
          { unit: "kg", weight: 0, type: "amrap", finished: false, reps: 0 },
        ],
      }],
    }] });
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!, ex = session.exercises[0]!;
    expect(session).toMatchObject({ source: "xunji", externalId: "xunji:142", localDate: day(), timezone: "+08:00",
      startMs: Date.UTC(2026, 2, 2, 2), endMs: Date.UTC(2026, 2, 2, 3), durationSec: 3_600,
      title: "Training", category: "strength", rpe: 8, notes: canary });
    expect(ex).toMatchObject({ rawName: "Row", muscleGroup: "back", equipment: "cable", laterality: "unilateral",
      supersetGroup: "A", notes: canary });
    expect(ex.sets.map((set) => set.setType)).toEqual(["warmup", "working", "dropset", "failure", "amrap"]);
    expect(ex.sets.map((set) => set.setIndex)).toEqual(ex.sets.map((_, i) => ex.sets[0]!.setIndex + i));
    expect(ex.sets[0]).toMatchObject({ inputUnit: "kg", weightKg: 20, reps: 12, completed: true });
    expect(ex.sets[1]).toMatchObject({ inputUnit: "lb", reps: 8, completed: false, rpe: 8.5, rir: 1 });
    expect(ex.sets[1]!.weightKg).toBeCloseTo(100 * 0.45359237, 7);
    expect(ex.sets[2]).toMatchObject({ durationSec: 30, distanceM: 20, inputUnit: "lb" });
    expect(ex.sets[2]!.weightKg).toBeCloseTo(40 * 0.45359237, 7);
    expect(ex.sets[3]).toMatchObject({ inputUnit: "bw", durationSec: 60, distanceM: 500, completed: true });
    expect(ex.sets[4]).toMatchObject({ weightKg: 0, reps: 0, completed: false, inputUnit: "kg" });
    expect(schemaDriftWarnings).toEqual({ "session.extra_flag": 1, "exercise.new_feature": 1, "set.tempo_code": 2 });
    expectSafe(schemaDriftWarnings);
  });

  it("accepts alternate envelopes and normalizes exercise, time and set field aliases", () => {
    const samples = [{
      workout_id: "A", train_date: day(), startTime: day() + "T07:00:00", endTime: day() + "T07:45:00",
      duration_min: 45, tz: "Europe/Paris", plan_name: "Plan", type: "conditioning", remark: canary,
      actions: [
        { movement_name: "Lift", body_part: "legs", groups: [{ kg: 10, isWarmup: true, count: 3 }] },
        { exercise_name: "Walk", records: [{ lbs: 4, warmup: true, distance_m: 10 }] },
      ],
    }];
    for (const envelope of [samples, { trains: samples }, { trainings: samples }, { workouts: samples },
      { records: samples }, { data: samples }, { data: { trains: samples } }]) {
      const { sessions, schemaDriftWarnings } = parsed(envelope);
      expect(sessions[0]).toMatchObject({ externalId: "xunji:A", localDate: day(), timezone: "Europe/Paris",
        startMs: Date.UTC(2026, 2, 2, 6), endMs: Date.UTC(2026, 2, 2, 6, 45), durationSec: 2_700,
        title: "Plan", category: "conditioning", notes: canary });
      const exercises = sessions[0]!.exercises;
      expect(exercises[0]).toMatchObject({ rawName: "Lift", muscleGroup: "legs", sets: [{ inputUnit: "kg", setType: "warmup", reps: 3 }] });
      expect(exercises[1]).toMatchObject({ rawName: "Walk", sets: [{ inputUnit: "lb", setType: "warmup", distanceM: 10 }] });
      expect(exercises[1]!.orderIndex - exercises[0]!.orderIndex).toBe(1);
      expect(schemaDriftWarnings).toEqual({});
    }
    const alternative = parsed([{ train_id: "B", started_at: midday, ended_at: midday + 10_000,
      duration: 10, utc_offset: "-05:00", exercises: [{ name: "Run", sets: [{ is_warmup: true }] }] }]);
    expect(alternative.sessions[0]).toMatchObject({ externalId: "xunji:B", timezone: "-05:00", startMs: midday,
      endMs: midday + 10_000, durationSec: 10, exercises: [{ sets: [{ setType: "warmup" }] }] });
    expect(parsed([{ start_ms: midday, end_ms: midday + 50_000, movements: [] }]).sessions[0])
      .toMatchObject({ startMs: midday, endMs: midday + 50_000 });
  });

  it("resolves source timezone, ISO offsets and fallback in order, including IANA summer time and half-hour offsets", () => {
    const when = "2026-07-01T10:20:00";
    const base = { movements: [], start_time: when };
    const summer = Date.UTC(2026, 6, 1, 10, 20);
    const cases = [
      [{ ...base, timezone: "America/New_York" }, { sourceTimezone: "Asia/Shanghai" }, "America/New_York", summer + 4 * 3_600_000],
      [{ ...base, end_time: "2026-07-01T11:20:00-05:00" }, { sourceTimezone: "Asia/Shanghai" }, "-05:00", summer + 5 * 3_600_000],
      [{ ...base, start_time: when + "Z" }, { fallbackTimezone: "Europe/Paris" }, "UTC", summer],
      [base, { sourceTimezone: "+05:30", fallbackTimezone: "UTC" }, "+05:30", summer - 5.5 * 3_600_000],
      [base, { fallbackTimezone: "Asia/Shanghai" }, "Asia/Shanghai", summer - 8 * 3_600_000],
      [base, {}, "UTC", summer],
    ] as const;
    for (const [session, options, timezone, startMs] of cases) {
      expect(parsed([session], options).sessions[0]).toMatchObject({ timezone, startMs });
    }
  });

  it("produces a deterministic content ID across upstream key order and aliases, and different IDs for different sessions", () => {
    const a = { name: "Training", movements: [{ name: "Row", sets: [{ kg: 10, count: 3 }] }] };
    const b = { exercises: [{ sets: [{ reps: 3, weight_kg: 10 }], name: "Row" }], title: "Training" };
    const base = parsed([a]).sessions[0]!.externalId;
    expect(base).toMatch(/^xunji:sha256:[0-9a-f]{24}$/);
    expect(parsed([b]).sessions[0]!.externalId).toBe(base);
    expect(parsed([{ ...a, name: "Different" }]).sessions[0]!.externalId).not.toBe(base);
  });

  it("rejects error envelopes and malformed collections, while recognized empty arrays are valid empty days", () => {
    for (const input of [{ trains: [] }, { ok: true, trains: [] }, { success: true, data: [] }, ...[0, "0", 200, "200"].map((code) => ({ code, trains: [] }))]) {
      expect(parsed(input).sessions).toEqual([]);
    }
    expect(parsed([{ movements: [{ name: "Lift", sets: [] }] }]).sessions[0]!.exercises[0]!.sets).toEqual([]);
    for (const bad of [null, "oops", {}, { code: 200 }, { data: {} }, { code: 400, trains: [] }, { code: "missing", trains: [] },
      { ok: false, trains: [] }, { success: false, data: [] }, { error: canary, trains: [] }, { trains: {} },
      { data: { code: 403, trains: [] } }, { trains: [null] }, { trains: [{ id: "1", movements: {} }] },
      { trains: [{ id: "1" }] }, { trains: [{ id: "1", movements: null }] },
      ...[{}, { sets: null }, { sets: {} }].map((setFields) => ({ trains: [{ id: "1", movements: [{ name: "Lift", ...setFields }] }] }))]) {
      const result = parse(bad);
      expect(result).toMatchObject({ ok: false, error: expect.any(String) });
      expectSafe(result);
    }
  });

  it("keeps credentials, upstream values and private notes out of status, saved state, errors and logs", async () => {
    const spies = (["log", "warn", "error", "debug", "info"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const f = fixture({ maxRetries: 0 });
    f.reply.send = async () => json({ trains: [{ id: "sample", notes: canary, extra_flag: key,
      [key]: canary, movements: [{ name: "Lift", notes: canary, sets: [{ reps: 1, tempo_code: key }] }] }] });
    const configured = await f.configure();
    expectSafe(configured);
    expectSafe(f.connector.getStatus());
    expectSafe(f.states);
    for (const opaque of [key, "an-opaque-test-credential"]) {
      expectSafe(new XunjiConnectorError("xunji_http_error", `${opaque} ${canary}`), opaque);
      f.reply.send = async () => { throw new Error(`${opaque} ${canary}`); };
      const error = await f.connector.configureAndValidate({ apiKey: opaque }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(XunjiConnectorError);
      expectSafe(error, opaque);
      expectSafe(f.connector.getStatus(), opaque);
      expectSafe(f.states, opaque);
      expectSafe(spies.flatMap((spy) => spy.mock.calls), opaque);
    }
  });
});
