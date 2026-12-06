import http from "node:http";
import { inspect } from "node:util";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  XUNJI_API_PATH, XUNJI_DEFAULT_BASE_URL, XUNJI_DEFAULT_ENDPOINT, XUNJI_SCHEMA_VERSION,
  XUNJI_VAULT_REF, XunjiConnector, XunjiConnectorError, createPinnedXunjiAgent, isBlockedIpAddress,
  parseXunjiDayResponse, resolveAndPinXunjiHost, validateXunjiBaseUrl,
  type XunjiConnectorOptions, type XunjiSyncStateRecord, type XunjiSyncStorePort,
  type XunjiTransport, type XunjiVaultPort,
} from "../packages/hub/src/connectors/xunji-connector.js";
import { registerCleanup } from "./helpers/temp-env.js";

const KEY = "xjllm_synthetic-test-credential-1234";
const CANARY = "fixture-private-value-must-stay-out-of-diagnostics";
const PUB_IP = { address: "93.184.216.34", family: 4 as const };
const MIDDAY = Date.UTC(2026, 2, 2, 12);
const day = (off = 0) => new Date(MIDDAY + off * 86_400_000).toISOString().slice(0, 10);
type Req = Parameters<XunjiTransport>[0];
type Commit = Parameters<XunjiSyncStorePort["commitSessions"]>[0];
const jsonResp = (payload: unknown, status = 200) => ({ status, body: JSON.stringify(payload) });
const okResp = () => jsonResp({ trains: [] });
const reqDate = (r: Req): string => JSON.parse(r.body).date;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture(opts: Partial<XunjiConnectorOptions> = {}) {
  const clock = { ms: MIDDAY };
  const gates = { write: true, health: true, workouts: true, epoch: 7 };
  const entries = new Map<string, Record<string, string>>();
  const storeData = { state: undefined as XunjiSyncStateRecord | undefined, accept: true };
  const states: XunjiSyncStateRecord[] = [];
  const commits: Commit[] = [];
  const requests: Req[] = [];
  const starts: number[] = [];
  const vault = {
    get: vi.fn(async (ref: string) => structuredClone(entries.get(ref))),
    set: vi.fn(async (ref: string, fields: Record<string, string>) => {
      entries.set(ref, structuredClone(fields));
    }),
    delete: vi.fn(async (ref: string) => {
      entries.delete(ref);
    }),
  } satisfies XunjiVaultPort;
  const store = {
    readSyncState: vi.fn<XunjiSyncStorePort["readSyncState"]>(() => structuredClone(storeData.state)),
    writeSyncState: vi.fn<XunjiSyncStorePort["writeSyncState"]>((st) => {
      storeData.state = structuredClone(st);
      states.push(structuredClone(st));
    }),
    commitSessions: vi.fn((inp: Commit) => {
      if (storeData.accept) commits.push(structuredClone(inp));
      return { committed: storeData.accept, sessionCount: storeData.accept ? inp.sessions.length : 0 };
    }),
  } satisfies XunjiSyncStorePort;
  const reply = { send: (async () => okResp()) as XunjiTransport };
  const dnsLookup = vi.fn(async () => PUB_IP);
  const rememberSecrets = vi.fn<(v: readonly string[]) => void>();
  const sleep = vi.fn(async (ms: number) => {
    clock.ms += ms;
  });
  const connector = new XunjiConnector({
    vault, store, canWrite: () => gates.write, isEnabled: () => gates.health,
    isWorkoutsAllowed: () => gates.workouts, getClearEpoch: () => gates.epoch,
    sourceTimezone: "UTC", now: () => clock.ms, sleep, random: () => 0.5,
    rememberSecrets, dnsLookup, backfillDays: 1, minRequestIntervalMs: 0,
    transport: async (r) => {
      requests.push(r);
      starts.push(clock.ms);
      return reply.send(r);
    },
    ...opts,
  });
  registerCleanup(() => connector.stop());
  const configure = () => connector.configureAndValidate({ apiKey: KEY });
  return { connector, clock, gates, vault, entries, store, storeData, states, commits, reply, requests, starts, dnsLookup, sleep, rememberSecrets, configure };
}

function expectSafe(val: unknown, secret = KEY) {
  const txt = inspect(val, { depth: null, maxArrayLength: null, maxStringLength: null, customInspect: false });
  expect([secret, "xjllm_", CANARY].some((frag) => txt.includes(frag))).toBe(false);
}

async function startRawServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rej);
      res();
    });
  });
  registerCleanup(
    () =>
      new Promise<void>((res) => {
        server.closeAllConnections();
        server.close(() => res());
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected loopback TCP listener");
  return `http://xunji-fixture.invalid:${addr.port}`;
}

function socketFixture(opts: Partial<XunjiConnectorOptions> = {}) {
  const dns = vi.fn(async () => ({ address: "127.0.0.1", family: 4 as const }));
  return { ...fixture({ transport: undefined, allowInsecureHttpForTest: true, allowPrivateIpForTest: true, dnsLookup: dns, ...opts }), dns };
}

describe("Xunji credentials, origin binding, SSRF pinning, and real HTTP transport", () => {
  it("probes today, backfills 29 days, isolates failed probes, enforces origin binding, rotates/rolls back, and reads legacy vault", async () => {
    const f = fixture({ backfillDays: undefined });
    const hist = deferred<void>();
    f.reply.send = async (r) => {
      if (reqDate(r) !== day()) await hist.promise;
      else expect(f.rememberSecrets).toHaveBeenCalledWith([KEY]);
      return jsonResp({ trains: [{ id: reqDate(r), movements: [] }] });
    };
    expect(await f.configure()).toMatchObject({ contractStatus: "candidate", authStatus: "ok", enabled: true });
    expect([XUNJI_SCHEMA_VERSION, XUNJI_DEFAULT_BASE_URL, XUNJI_API_PATH, XUNJI_DEFAULT_ENDPOINT, XUNJI_VAULT_REF])
      .toEqual(["train_open_api_v2", "https://trains.xunjiapp.cn", "/api_trains_for_llm_v2", "https://trains.xunjiapp.cn/api_trains_for_llm_v2", "health:xunji:default"]);
    expect(f.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: KEY, boundOrigin: XUNJI_DEFAULT_BASE_URL });
    hist.resolve();
    await vi.waitFor(() => expect(f.commits).toHaveLength(30));
    expect(f.commits.map((c) => c.localDate)).toEqual(Array.from({ length: 30 }, (_, i) => day(-i)));
    expect(f.commits.slice(1).every((c) => c.isBackfill && c.expectedClearEpoch === 7)).toBe(true);
    expectSafe(f.states);

    for (const [resp, code] of [
      [jsonResp({ detail: CANARY }, 403), "xunji_auth_failed"],
      [jsonResp({ detail: CANARY }, 503), "xunji_http_error"],
      [jsonResp({ unexpected: CANARY }), "xunji_parse_error"],
      [{ status: 200, body: CANARY }, "xunji_parse_error"],
    ] as const) {
      const fp = fixture({ backfillDays: 30 });
      fp.reply.send = async () => resp;
      await expect(fp.configure()).rejects.toMatchObject({ code });
      expect(fp.vault.set).not.toHaveBeenCalled();
      expect(fp.commits).toEqual([]);
      expectSafe(fp.states);
    }

    const fo = fixture();
    await fo.configure();
    await expect(fo.connector.configureAndValidate({ baseUrl: "https://other.example", enabled: false })).rejects.toMatchObject({ code: "xunji_origin_mismatch" });
    expect(fo.connector.getStatus().authStatus).toBe("origin_mismatch");
    const ft = fixture();
    await ft.configure();
    ft.storeData.state!.config!.baseUrl = "https://other.example/p";
    await expect(ft.connector.syncNow()).rejects.toMatchObject({ code: "xunji_origin_mismatch" });

    const fr = fixture();
    await fr.configure();
    fr.vault.set.mockRejectedValueOnce(new Error(CANARY));
    await expect(fr.connector.configureAndValidate({ apiKey: "rep", baseUrl: "https://new.example" })).rejects.toBeInstanceOf(XunjiConnectorError);
    expect(fr.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: KEY, boundOrigin: XUNJI_DEFAULT_BASE_URL });
    fr.store.commitSessions.mockImplementationOnce(() => {
      throw new Error(CANARY);
    });
    await expect(fr.connector.configureAndValidate({ apiKey: "rep", baseUrl: "https://new.example" })).rejects.toBeInstanceOf(XunjiConnectorError);
    expect(fr.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: KEY, boundOrigin: XUNJI_DEFAULT_BASE_URL });
    await fr.connector.configureAndValidate({ apiKey: "rep", baseUrl: "https://new-proxy.example/p" });
    expect(fr.entries.get(XUNJI_VAULT_REF)).toEqual({ apiKey: "rep", boundOrigin: "https://new-proxy.example" });
    fr.entries.set(XUNJI_VAULT_REF, { payload: JSON.stringify({ apiKey: KEY, boundOrigin: "https://new-proxy.example" }) });
    await fr.connector.syncDateOnDemand(day(-3));
    expect(fr.requests.at(-1)!.headers.Authorization).toBe(`Bearer ${KEY}`);

    const ftz = fixture({ sourceTimezone: "America/Los_Angeles" });
    ftz.clock.ms = Date.UTC(2026, 2, 2, 23, 45);
    await ftz.connector.configureAndValidate({ apiKey: KEY, timezone: "Asia/Shanghai" });
    expect(ftz.requests.map(reqDate)).toEqual([day(1)]);
  });

  it("validates URLs, blocks private/mapped/multicast SSRF targets, pins DNS + TLS SNI, and guards real HTTP transport", async () => {
    const origin = "https://proxy.example";
    expect(validateXunjiBaseUrl(`${origin}/tenant/`).endpointUrl.href).toBe(`${origin}/tenant${XUNJI_API_PATH}`);
    for (const bad of ["broken", "file:///tmp/x", "http://example.com", "https://u:p@example.com", `${origin}/?a=b`, `${origin}/#a`]) {
      expect(() => validateXunjiBaseUrl(bad)).toThrowError(expect.objectContaining({ code: "xunji_invalid_url" }));
    }
    const blockedIps = [
      "0.0.0.0", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.3.2.1", "169.254.169.254",
      "172.16.0.1", "192.168.4.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1",
      "fe80::1%en0", "ff02::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::10.0.0.1",
    ];
    const unusedDns = vi.fn(async () => PUB_IP);
    for (const ip of blockedIps) {
      expect(isBlockedIpAddress(ip), ip).toBe(true);
      await expect(resolveAndPinXunjiHost(ip, unusedDns)).rejects.toMatchObject({ code: "xunji_ssrf_blocked" });
    }
    for (const host of ["LOCALHOST", "host.localhost", "service.local", "gateway.internal", "host.local."]) {
      await expect(resolveAndPinXunjiHost(host, unusedDns)).rejects.toMatchObject({ code: "xunji_ssrf_blocked" });
    }
    expect(unusedDns).not.toHaveBeenCalled();
    for (const safe of [PUB_IP.address, "100.63.255.255", "172.32.0.1", "2001:4860:4860::8888", "64:ff9b::5db8:d822"]) {
      expect(isBlockedIpAddress(safe), safe).toBe(false);
    }
    await expect(fixture({ dnsLookup: async () => [PUB_IP, { address: "::1", family: 6 }] }).configure()).rejects.toMatchObject({ code: "xunji_ssrf_blocked" });

    const dns = vi.fn().mockResolvedValueOnce([PUB_IP]).mockResolvedValue({ address: "127.0.0.1", family: 4 });
    const pinned = await resolveAndPinXunjiHost("fitness.example", dns);
    const agent = createPinnedXunjiAgent(pinned, "fitness.example");
    registerCleanup(() => agent.destroy());
    expect(agent.options.servername).toBe("fitness.example");
    for (const all of [false, true]) {
      const out = await new Promise<unknown>((res, rej) =>
        agent.options.lookup!("fitness.example", { all }, (e: Error | null, a: unknown, fam?: number) => (e ? rej(e) : res(all ? a : { address: a, family: fam }))),
      );
      expect(out).toEqual(all ? [PUB_IP] : PUB_IP);
    }
    expect(dns).toHaveBeenCalledTimes(1);

    const got: Array<{ url?: string; headers: http.IncomingHttpHeaders }> = [];
    const u1 = await startRawServer(async (req, res) => {
      for await (const _c of req) { /* drain */ }
      got.push({ url: req.url, headers: req.headers });
      res.end('{"trains":[]}');
    });
    await socketFixture().connector.configureAndValidate({ baseUrl: `${u1}/proxy`, apiKey: KEY });
    expect([got[0]!.url, got[0]!.headers.authorization]).toEqual([`/proxy${XUNJI_API_PATH}`, `Bearer ${KEY}`]);
    expect(got[0]!.headers).not.toHaveProperty("x-api-key");

    const rPaths: string[] = [];
    const uRedir = await startRawServer((req, res) => {
      rPaths.push(req.url!);
      if (req.url === XUNJI_API_PATH) res.writeHead(302, { location: "/target" });
      res.end();
    });
    await expect(socketFixture().connector.configureAndValidate({ baseUrl: uRedir, apiKey: KEY })).rejects.toMatchObject({ code: "xunji_redirect_blocked" });
    expect(rPaths).toEqual([XUNJI_API_PATH]);

    for (const [enc, pack] of [["identity", (d: Buffer) => d], ["gzip", gzipSync], ["deflate", deflateSync], ["br", brotliCompressSync]] as const) {
      let bomb = false;
      const valid = Buffer.from('{"trains":[]}');
      const over = pack(Buffer.concat([Buffer.alloc(8192, " "), valid]));
      const u = await startRawServer((_req, res) => {
        res.setHeader("content-encoding", enc);
        if (!bomb) return void res.end(pack(valid));
        res.write(over.subarray(0, Math.floor(over.length / 2)));
        res.write(over.subarray(Math.floor(over.length / 2)));
      });
      const fb = socketFixture({ maxResponseBytes: 512, requestTimeoutMs: 1000 });
      await fb.connector.configureAndValidate({ baseUrl: u, apiKey: KEY });
      bomb = true;
      await expect(fb.connector.syncNow(), enc).rejects.toMatchObject({ code: "xunji_response_too_large" });
    }

    let closed = false;
    const uTrickle = await startRawServer((_req, res) => {
      res.write(" ");
      const t = setInterval(() => res.write(" "), 8);
      res.on("close", () => {
        clearInterval(t);
        closed = true;
      });
    });
    await expect(socketFixture({ requestTimeoutMs: 300, connectTimeoutMs: 1000 }).connector.configureAndValidate({ baseUrl: uTrickle, apiKey: KEY })).rejects.toMatchObject({ code: "xunji_timeout" });
    await vi.waitFor(() => expect(closed).toBe(true));

    let sz = 2 * 1024 * 1024;
    const u2m = await startRawServer((_req, res) => res.end('{"trains":[]}'.padEnd(sz, " ")));
    const f2m = socketFixture();
    await f2m.connector.configureAndValidate({ baseUrl: u2m, apiKey: KEY });
    sz += 1;
    await expect(f2m.connector.syncNow()).rejects.toMatchObject({ code: "xunji_response_too_large" });
  });
});

describe("Xunji pacing, breaker, lifecycle, schema mapping, and credential safety", () => {
  it("enforces 1s pacing, key-scoped budget/cooldowns, Retry-After, jittered retries, 429 defer, and 3x401/403 breaker", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fp = fixture({ backfillDays: 4, minRequestIntervalMs: undefined, pollIntervalMs: 30 * 60_000 });
    await fp.connector.start();
    await fp.configure();
    await Promise.all([fp.connector.syncNow(), fp.connector.syncDateOnDemand(day(-5)), fp.connector.syncDateOnDemand(day(-6))]);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await vi.waitFor(() => expect(fp.commits).toHaveLength(8));
    for (let i = 1; i < fp.starts.length; i++) expect(fp.starts[i]! - fp.starts[i - 1]!).toBeGreaterThanOrEqual(1000);
    vi.useRealTimers();

    const fb = fixture({ dailyRequestBudget: 3 });
    await fb.configure();
    fb.reply.send = async () => ({ status: 429, headers: { "retry-after": "10" }, body: CANARY });
    await expect(fb.connector.syncNow()).rejects.toMatchObject({ code: "xunji_rate_limited", retryAfterMs: 10_000 });
    fb.reply.send = async () => okResp();
    await fb.connector.configureAndValidate({ apiKey: "second-key" });
    await expect(fb.configure()).rejects.toMatchObject({ code: "xunji_rate_limited" });
    fb.clock.ms += 10_000;
    await fb.configure();
    await expect(fb.connector.syncNow()).rejects.toMatchObject({ code: "xunji_daily_budget_exhausted" });
    fb.clock.ms += 86_400_000;
    await fb.connector.syncNow();

    const fj = fixture({ sourceTimezone: "Asia/Shanghai", maxRetries: 2, random: () => 0.5, retryBaseDelayMs: 1000 });
    await fj.configure();
    const shMid = Date.UTC(2026, 2, 2, 16);
    fj.clock.ms = shMid - 250;
    fj.reply.send = vi.fn<XunjiTransport>()
      .mockResolvedValueOnce(jsonResp({ message: CANARY }, 503))
      .mockRejectedValueOnce(Object.assign(new Error(CANARY), { code: "ECONNRESET" }))
      .mockResolvedValueOnce(okResp());
    await fj.connector.syncNow();
    expect(fj.starts.slice(1)).toEqual([shMid - 250, shMid + 500, shMid + 2000]);
    expect(fj.requests.slice(1).map(reqDate)).toEqual([day(), day(), day()]);

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fbr = fixture({ pollIntervalMs: 300_000, backfillDays: 1 });
    await fbr.connector.start();
    await fbr.configure();
    fbr.reply.send = async () => jsonResp({ error: CANARY }, 401);
    await expect(fbr.connector.syncNow()).rejects.toMatchObject({ code: "xunji_auth_failed" });
    fbr.reply.send = async () => okResp();
    await fbr.connector.syncNow();
    expect(fbr.storeData.state?.consecutiveAuthFails).toBe(0);
    fbr.reply.send = async () => jsonResp({ error: CANARY }, 403);
    for (let i = 1; i <= 3; i++) await expect(fbr.connector.syncDateOnDemand(day(-5), { force: true })).rejects.toMatchObject({ code: "xunji_auth_failed" });
    expect(fbr.connector.getStatus().authStatus).toBe("reauth_required");
    const calls = fbr.requests.length;
    await vi.advanceTimersByTimeAsync(900_000);
    expect(fbr.requests).toHaveLength(calls);
    fbr.reply.send = async () => okResp();
    await fbr.connector.configureAndValidate({ apiKey: "recovered-key" });
    expect(fbr.storeData.state).toMatchObject({ consecutiveAuthFails: 0, config: { authStatus: "ok" } });
    vi.useRealTimers();
  });

  it("handles timer overlap, throttling, gates, cursor safety, clearAll/disable/disconnect abort, schema mapping, and zero leaks", async () => {
    const ft = fixture();
    await ft.configure();
    const sim = await Promise.all([ft.connector.syncDateOnDemand(day(-3)), ft.connector.syncDateOnDemand(day(-3))]);
    expect(sim.filter((r) => r.ok)).toHaveLength(1);
    ft.clock.ms += 60_000;
    expect((await ft.connector.syncDateOnDemand(day(-3))).ok).toBe(true);
    expect((await ft.connector.syncDateOnDemand(day(-3), { force: true })).ok).toBe(true);
    await expect(ft.connector.syncDateOnDemand("2026-02-30", { force: true })).rejects.toBeInstanceOf(XunjiConnectorError);

    for (const gate of ["standby", "health disabled", "workouts disallowed"] as const) {
      const fg = fixture();
      fg.entries.set(XUNJI_VAULT_REF, { apiKey: KEY, boundOrigin: XUNJI_DEFAULT_BASE_URL });
      fg.storeData.state = { enabled: true, vaultRef: XUNJI_VAULT_REF, boundOrigin: XUNJI_DEFAULT_BASE_URL, config: { baseUrl: XUNJI_DEFAULT_BASE_URL, timezone: "UTC", authStatus: "ok" }, consecutiveAuthFails: 0, schemaDriftCount: 0, schemaDriftKeys: {} };
      fg.gates.write = gate !== "standby";
      fg.gates.health = gate !== "health disabled";
      fg.gates.workouts = gate !== "workouts disallowed";
      expect(await fg.connector.syncDateOnDemand(day(-1), { force: true })).toMatchObject({ ok: false, skipped: true });
      if (gate === "standby") await expect(fg.configure()).rejects.toMatchObject({ code: "xunji_read_only" });
    }

    const fc = fixture({ backfillDays: 3 });
    const ent = deferred<AbortSignal>();
    const rel = deferred<void>();
    fc.reply.send = async (r) => {
      if (reqDate(r) === day(-1)) {
        ent.resolve(r.signal);
        await rel.promise;
      }
      return jsonResp({ trains: [{ id: "1", extra_flag: CANARY, movements: [] }] });
    };
    await fc.configure();
    const sig = await ent.promise;
    fc.gates.epoch += 1;
    const clr = fc.connector.onClearAll(fc.gates.epoch);
    await vi.waitFor(() => expect(sig.aborted).toBe(true));
    await clr;
    rel.resolve();
    expect(fc.storeData.state?.schemaDriftCount).toBe(0);
    expect(fc.storeData.state?.lastSyncedDate).toBeUndefined();
    await fc.connector.disconnect();
    expect(fc.vault.delete).toHaveBeenCalledWith(XUNJI_VAULT_REF);
    expect(fc.connector.getStatus().authStatus).toBe("unconfigured");

    const p1 = parseXunjiDayResponse({
      trains: [{
        id: 142, date: day(), start_time: `${day()}T10:00:00+08:00`, end_time: `${day()}T11:00:00+08:00`,
        duration_sec: 3600, title: "Training", notes: CANARY, rpe: 8, extra_flag: KEY,
        movements: [{
          name: "Row", muscle_group: "back", equipment: "cable", laterality: "unilateral", superset_group: "A", new_feature: CANARY,
          sets: [
            { weight_kg: 20, reps: 12, set_type: "热身", tempo_code: CANARY, completed: true },
            { weight_lb: 100, count: 8, set_type: "正式", tempo_code: KEY, done: false, rpe: 8.5, rir: 1 },
            { weight: 40, weight_unit: "lb", type: "递减", duration_sec: 30, distance_m: 20 },
            { is_bodyweight: true, type: "力竭", finished: true, duration: 60, distance_km: 0.5 },
            { unit: "kg", weight: 0, type: "amrap", finished: false, reps: 0 },
          ],
        }],
      }],
    }, { localDate: day() });
    expect(p1.ok).toBe(true);
    if (p1.ok) {
      expect(p1.sessions[0]!.exercises[0]!.sets.map((s) => s.setType)).toEqual(["warmup", "working", "dropset", "failure", "amrap"]);
      expect(p1.schemaDriftWarnings).toEqual({ "session.extra_flag": 1, "exercise.new_feature": 1, "set.tempo_code": 2 });
      expectSafe(p1.schemaDriftWarnings);
    }
    const a = { name: "Training", movements: [{ name: "Row", sets: [{ kg: 10, count: 3 }] }] };
    const b = { exercises: [{ sets: [{ reps: 3, weight_kg: 10 }], name: "Row" }], title: "Training" };
    const pa = parseXunjiDayResponse([a], { localDate: day() });
    const pb = parseXunjiDayResponse({ data: { trains: [b] } }, { localDate: day() });
    expect(pa.ok && pb.ok && pa.sessions[0]!.externalId === pb.sessions[0]!.externalId).toBe(true);
    for (const bad of [null, {}, { code: 400, trains: [] }, { ok: false, trains: [] }, { error: CANARY, trains: [] }, { trains: [{ id: "1" }] }]) {
      const r = parseXunjiDayResponse(bad, { localDate: day() });
      expect(r.ok).toBe(false);
      expectSafe(r);
    }
    const spies = (["log", "warn", "error", "debug", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const fl = fixture({ maxRetries: 0 });
    fl.reply.send = async () => {
      throw new Error(`${KEY} ${CANARY}`);
    };
    const err = await fl.configure().catch((e) => e);
    expectSafe(err);
    expectSafe(fl.connector.getStatus());
    expectSafe(fl.states);
    expectSafe(spies.flatMap((s) => s.mock.calls));
  });
});
