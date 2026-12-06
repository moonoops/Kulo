import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_DAILY_METRIC_KEYS,
  type ChatDisplayItem, type LiveStreamState, type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import {
  createPushOutboundRequester, evaluatePushOutboundAddress, validatePushOutboundTarget,
  type PushOutboundGuardOptions, type PushOutboundHttpRequest,
} from "../packages/hub/src/push-outbound-guard.js";
import { mentionsHealth, PushPrivacyTracker, type PushPrivacyPort } from "../packages/hub/src/push-privacy.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const host = "push.example.test";
const pubV4 = "8.8.8.8";
const pubV6 = "2606:4700:4700::1111";
const selfV4 = "192.168.50.19";
const selfV6 = "fd42:1234::7";
const selfGlob = "2606:4700::7";
const hubPort = 47123;
const pol = { selfIps: new Set([selfV4, selfV6, selfGlob]), forbiddenSelfPorts: new Set([hubPort]) };
const blocked = { ok: false, code: "outbound_blocked" };
const opts = (ov: Partial<PushOutboundGuardOptions> = {}): PushOutboundGuardOptions => ({
  getForbiddenSelfPorts: () => pol.forbiddenSelfPorts, getSelfIps: () => pol.selfIps, ...ov,
});
const rec = (address: string) => ({ address, family: net.isIP(address) });
const post = (url: string, ov: Partial<PushOutboundHttpRequest> = {}): PushOutboundHttpRequest => ({
  url, method: "POST", headers: { "content-type": "text/plain" }, body: "通知", timeoutMs: 2500, ...ov,
});

async function listen(srv: net.Server): Promise<number> {
  const socks = new Set<net.Socket>();
  srv.on("connection", (s) => {
    socks.add(s);
    s.once("close", () => socks.delete(s));
  });
  await new Promise<void>((res, rej) => srv.once("error", rej).listen(0, "127.0.0.1", () => res()));
  registerCleanup(() => new Promise<void>((res, rej) => {
    srv.close((e) => (e ? rej(e) : res()));
    for (const s of socks) s.destroy();
  }));
  return (srv.address() as net.AddressInfo).port;
}

const setProxy = (port: number) => stubEnv({
  http_proxy: undefined, https_proxy: undefined, all_proxy: undefined, ALL_PROXY: undefined,
  HTTP_PROXY: `http://127.0.0.1:${port}`, HTTPS_PROXY: `http://127.0.0.1:${port}`,
  no_proxy: "unrelated.example.test", NO_PROXY: "unrelated.example.test",
});

function makeCert() {
  const dir = useTempDir("kulo-push-outbound-", { autoCleanup: false });
  const key = path.join(dir, "k.pem");
  const cert = path.join(dir, "c.pem");
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`,
    ], { stdio: "ignore" });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("push outbound address policy and target validation", () => {
  it.each([
    ["metadata", ["169.254.169.254", "169.254.0.42", "100.100.100.200", "fd00:ec2::254", "FD00:0EC2:0:0:0:0:0:0254", "fe80::1", "febf::1234"]],
    ["mapped", ["::ffff:169.254.169.254", "::ffff:100.100.100.200", "0:0:0:0:0:ffff:6464:64c8", "::a9fe:a9fe", "::100.100.100.200", "0:0:0:0:0:0:a9fe:a9fe", "::ffff:198.18.1.1", "::224.0.0.1"]],
    ["NAT64", ["64:ff9b::a9fe:a9fe", "64:ff9b::169.254.169.254", "64:ff9b::100.100.100.200", "64:ff9b:1:a9fe:a9:fe00::", "64:ff9b:1:6464:64:c800::", "64:ff9b:1::a9fe:a9fe", "64:ff9b:1::6464:64c8"]],
    ["reserved", ["0.0.0.0", "0.31.7.52", "::", "0:0:0:0:0:0:0:0", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "ff02::1", "ff0e::1234"]],
    ["Fake-IP", ["198.18.0.0", "198.18.0.1", "198.19.255.255", "::ffff:c612:0001", "64:ff9b::c613:1234"]],
  ] satisfies [string, string[]][])("blocks %s on ordinary ports", (_g, addrs) => {
    for (const a of addrs) expect(evaluatePushOutboundAddress(a, 443, pol), a).toMatchObject(blocked);
  });

  it("permits public/private IPs and guards loopback/self IPs only on Hub ports", () => {
    for (const a of [pubV4, pubV6]) expect(evaluatePushOutboundAddress(a, hubPort, pol), a).toMatchObject({ ok: true, direct: false });
    const priv = [
      "10.17.8.3", "172.16.0.1", "172.31.255.253", "192.168.50.20", "100.64.0.1", "100.127.255.254",
      "100.100.100.201", "fc01::7", "fd12::1", "fdab::cafe", "::ffff:10.0.0.5", "64:ff9b:1:a00:0:500::", "64:ff9b:1::a00:5",
    ];
    for (const a of priv) expect(evaluatePushOutboundAddress(a, hubPort, pol), a).toMatchObject({ ok: true, direct: true });
    const locals = [
      "127.0.0.1", "127.254.1.3", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.1.8", "::7f00:108", "64:ff9b::7f00:1",
      "64:ff9b::7f00:108", "::ffff:127.0.0.1", selfV4, "::ffff:c0a8:3213", "::192.168.50.19",
      selfV6, "FD42:1234:0000:0000:0000:0000:0000:0007", selfGlob,
    ];
    for (const a of locals) {
      expect(evaluatePushOutboundAddress(a, hubPort, pol), a).toMatchObject(blocked);
      expect(evaluatePushOutboundAddress(a, hubPort + 1, pol), a).toMatchObject({ ok: true, direct: true });
    }
  });

  it("validates targets before DNS, checks OS/mixed DNS/refresh, masks errors, and bounds DNS", async () => {
    const preLookup = vi.fn().mockResolvedValue([rec(pubV4)]);
    const badUrls = [
      "/relative", "//push.example.test/event", "file:///event", "ftp://push.example.test/event",
      "https://owner:example@push.example.test/event", "https://@push.example.test/event",
      "https://push.example.test:0/event", "https://push.example.test:65536/event", "https:///event",
      "http://push.example.test\\path", "http://push.example.test/e\nvent",
    ];
    for (const u of badUrls) expect(await validatePushOutboundTarget(u, opts({ lookup: preLookup })), u).toMatchObject({ ok: false, code: "invalid_target" });
    const meta = [
      "http://metadata.google.internal/", "https://METADATA.GOOGLE.INTERNAL./", "https://metadata.goog/",
      "http://100.100.100.200/", "http://[fd00:ec2::254]/", "https://[64:ff9b:1:a9fe:a9:fe00::]/",
    ];
    for (const u of meta) expect(await validatePushOutboundTarget(u, opts({ lookup: preLookup })), u).toMatchObject(blocked);
    expect(preLookup).not.toHaveBeenCalled();
    const def = opts({ getForbiddenSelfPorts: () => new Set([80, 443]) });
    expect([
      await validatePushOutboundTarget("http://127.0.0.2/", def),
      await validatePushOutboundTarget("https://[::1]/", def),
      await validatePushOutboundTarget("https://127.0.0.2:8443/", def),
    ]).toMatchObject([blocked, blocked, { ok: true, direct: true }]);

    const osIps = Object.values(networkInterfaces()).flatMap((e) => (e ?? []).map((x) => x.address));
    expect(osIps.length).toBeGreaterThan(0);
    for (const a of osIps) {
      const r = await validatePushOutboundTarget(`https://${host}:${hubPort}/`, {
        getForbiddenSelfPorts: () => new Set([hubPort]), lookup: async () => [rec(a.split("%", 1)[0]!)],
      });
      expect(r.ok ? "permitted" : r.code).toBe("outbound_blocked");
    }
    for (const bad of ["169.254.169.254", "100.100.100.200", "fd00:ec2::254", selfV4, selfV6, "::ffff:c0a8:3213"]) {
      for (const ans of [[pubV4, bad], [bad, pubV6]]) {
        const lookup = vi.fn().mockResolvedValue(ans.map(rec));
        expect(await validatePushOutboundTarget(`https://${host}:${hubPort}/send`, opts({ lookup }))).toMatchObject(blocked);
        expect(lookup).toHaveBeenCalledExactlyOnceWith(host, { all: true, verbatim: true });
      }
    }
    for (const loc of ["10.0.0.2", selfGlob]) {
      const lookup = vi.fn().mockResolvedValue([rec(pubV4), rec(loc)]);
      expect(await validatePushOutboundTarget(`https://${host}:${hubPort + 1}/send`, opts({ lookup }))).toMatchObject({ ok: true, direct: true });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(host, { all: true, verbatim: true });
    }

    let ports = new Set<number>();
    let ips = new Set<string>();
    const q = Promise.withResolvers<void>();
    const ans = Promise.withResolvers<ReturnType<typeof rec>[]>();
    const dynLookup = vi.fn(async () => {
      q.resolve();
      return ans.promise;
    });
    const dyn = opts({ getForbiddenSelfPorts: () => ports, getSelfIps: () => ips, lookup: dynLookup });
    const pend = validatePushOutboundTarget(`http://${host}:${hubPort}/`, dyn);
    await q.promise;
    ports = new Set([hubPort]);
    ips = new Set([selfV4]);
    ans.resolve([rec(selfV4)]);
    expect(await pend).toMatchObject(blocked);
    ports = new Set();
    expect(await validatePushOutboundTarget(`http://${host}:${hubPort}/`, dyn)).toMatchObject({ ok: true, address: selfV4, family: 4, direct: true });

    const errSend = createPushOutboundRequester(opts({
      lookup: vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("resolver-private-fixture")),
    }));
    for (let i = 0; i < 2; i++) {
      const r = await errSend(post(`https://${host}/`));
      expect(r).toMatchObject({ ok: false, code: "transport_error" });
      expect(JSON.stringify(r)).not.toContain("resolver-private-fixture");
    }
    const resolveProxy = vi.fn(() => new URL("socks5://proxy.example.test:1080"));
    const proxySend = createPushOutboundRequester(opts({ lookup: async () => [rec(pubV4)], resolveProxy }));
    expect(await proxySend(post(`https://${host}/`))).toMatchObject({ ok: false, code: "transport_error" });
    expect(resolveProxy).toHaveBeenCalledOnce();

    const q2 = Promise.withResolvers<void>();
    const a2 = Promise.withResolvers<ReturnType<typeof rec>[]>();
    const stallLookup = vi.fn().mockImplementationOnce(() => a2.promise).mockImplementationOnce(() => {
      q2.resolve();
      return a2.promise;
    });
    const stallSend = createPushOutboundRequester(opts({ lookup: stallLookup }));
    try {
      expect(await stallSend(post(`https://${host}/`, { timeoutMs: 50 }))).toMatchObject({ ok: false, code: "timeout" });
      const ac = new AbortController();
      const p2 = stallSend(post(`https://${host}/`), ac.signal);
      await q2.promise;
      ac.abort();
      expect(await p2).toMatchObject({ ok: false, code: "transport_error" });
    } finally {
      a2.resolve([rec("169.254.169.254")]);
    }
  }, 4000);
});

describe("push outbound HTTP/TLS/CONNECT transport", () => {
  let id: ReturnType<typeof makeCert>;
  beforeAll(() => { id = makeCert(); });

  it("pins DNS, bypasses proxy, validates TLS SNI & CONNECT tunnels, and bounds stalled CONNECT", async () => {
    const srv = await createMockHttpServer(() => ({ status: 202, body: "accepted" }));
    let proxyHits = 0;
    const deadProxy = http.createServer((_q, s) => {
      proxyHits++;
      s.writeHead(502).end();
    });
    deadProxy.on("connect", (_q, c) => {
      proxyHits++;
      c.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    setProxy(await listen(deadProxy));
    const target = post(`http://${host}:${srv.port}/events?q=one`, { headers: { hOsT: "wrong.example.test" } });
    const prev = net.getDefaultAutoSelectFamily();
    try {
      for (const auto of [true, false]) {
        net.setDefaultAutoSelectFamily(auto);
        const lookup = vi.fn().mockResolvedValueOnce([rec("127.0.0.1")]).mockResolvedValue([rec("169.254.169.254")]);
        const send = createPushOutboundRequester(opts({ lookup, getForbiddenSelfPorts: () => new Set() }));
        expect(await send(target)).toMatchObject({ ok: true, status: 202, bodyText: "accepted" });
        expect(lookup).toHaveBeenCalledExactlyOnceWith(host, { all: true, verbatim: true });
        expect(await send(target)).toMatchObject(blocked);
        expect(lookup).toHaveBeenCalledTimes(2);
      }
    } finally {
      net.setDefaultAutoSelectFamily(prev);
    }
    expect(srv.requests.map((r) => ({ host: r.headers.host, path: r.url, body: r.text, method: r.method })))
      .toEqual(Array(2).fill({ host: `${host}:${srv.port}`, path: "/events?q=one", body: "通知", method: "POST" }));
    expect(proxyHits).toBe(0);

    const tlsSeen: Array<{ sni: string | false | null; host?: string; path?: string }> = [];
    const tlsPort = await listen(https.createServer(id, (req, res) => {
      tlsSeen.push({ sni: (req.socket as TLSSocket).servername, host: req.headers.host, path: req.url });
      res.end("ok");
    }));
    const sendTls = createPushOutboundRequester(opts({
      lookup: async () => [rec("127.0.0.1")], getForbiddenSelfPorts: () => new Set(), tlsOptions: { ca: id.cert },
    }));
    expect(await sendTls(post(`https://${host}:${tlsPort}/`))).toMatchObject({ ok: true, status: 200, bodyText: "ok" });
    expect(await sendTls(post(`https://other.example.test:${tlsPort}/`))).toMatchObject({ ok: false, code: "transport_error" });
    expect(tlsSeen.splice(0)).toEqual([{ sni: host, host: `${host}:${tlsPort}`, path: "/" }]);

    const extPort = 9443;
    const auths = [`${pubV4}:${extPort}`, `[${pubV6}]:${extPort}`];
    const tunnels: Array<{ target?: string; host?: string }> = [];
    const proxy = http.createServer();
    proxy.on("connect", (req, client, head) => {
      tunnels.push({ target: req.url, host: req.headers.host });
      if (!auths.includes(req.url ?? "")) {
        client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
      }
      const up = net.connect(tlsPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        client.pipe(up).pipe(client);
      });
      up.on("error", () => client.destroy());
      client.on("error", () => up.destroy()).once("close", () => up.destroy());
    });
    setProxy(await listen(proxy));
    for (const addr of [pubV4, pubV6]) {
      const lookup = vi.fn().mockResolvedValueOnce([rec(addr)]).mockResolvedValue([rec("169.254.169.254")]);
      const send = createPushOutboundRequester(opts({ lookup, tlsOptions: { ca: id.cert } }));
      expect(await send(post(`https://${host}:${extPort}/send?test=1`))).toMatchObject({ ok: true, status: 200, bodyText: "ok" });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(host, { all: true, verbatim: true });
    }
    expect(tunnels).toEqual(auths.map((a) => ({ target: a, host: a })));
    expect(tlsSeen).toEqual(Array(2).fill({ sni: host, host: `${host}:${extPort}`, path: "/send?test=1" }));

    const conn = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const stall = http.createServer();
    stall.on("connect", (_q, s) => {
      conn.resolve();
      s.once("close", () => closed.resolve()).once("end", () => s.end()).resume();
    });
    setProxy(await listen(stall));
    const p = createPushOutboundRequester(opts({ lookup: async () => [rec(pubV4)] }))(post(`https://${host}:9443/`, { timeoutMs: 750 }));
    await conn.promise;
    expect(await p).toMatchObject({ ok: false, code: "timeout" });
    await closed.promise;
  }, 6000);

  it("blocks 3xx redirects, enforces 64KiB/UTF-8 caps, bounds stalled body, and strips error bodies", async () => {
    const cap = 64 * 1024;
    const seen: string[] = [];
    const closed = Promise.withResolvers<void>();
    const port = await listen(http.createServer((req, res) => {
      const u = req.url!;
      if (u.startsWith("/r/")) {
        seen.push(u.slice(2));
        if (u === "/r/next") {
          res.end("unexpected");
          return;
        }
        res.writeHead(Number(u.slice(3)), { location: "/r/next" });
        res.flushHeaders();
        return;
      }
      if (u === "/utf8") {
        res.end("通知");
        return;
      }
      if (u === "/exact" || u === "/over") {
        res.write(Buffer.alloc(cap / 2, 97));
        res.end(Buffer.alloc(cap / 2 + (u === "/over" ? 1 : 0), 97));
        return;
      }
      if (u === "/stall") {
        res.once("close", () => closed.resolve());
        res.write("partial");
        return;
      }
      res.writeHead(403).end("private-response-fixture");
    }));
    const send = createPushOutboundRequester(opts({ getForbiddenSelfPorts: () => new Set() }));
    const origin = `http://127.0.0.1:${port}`;
    const codes = [300, 301, 302, 303, 304, 307, 308, 399];
    for (const s of codes) expect(await send(post(`${origin}/r/${s}`))).toMatchObject({ ...blocked, status: s });
    expect(seen).toEqual(codes.map((s) => `/${s}`));
    const exact = await send(post(origin + "/exact"));
    expect(exact.ok && Buffer.byteLength(exact.bodyText)).toBe(cap);
    expect([
      await send(post(origin + "/over")),
      await send(post(origin + "/over", { maxResponseBytes: cap * 2 })),
      await send(post(origin + "/utf8", { maxResponseBytes: 6 })),
      await send(post(origin + "/utf8", { maxResponseBytes: 5 })),
      await send(post(origin + "/stall", { timeoutMs: 500 })),
    ]).toMatchObject([
      { ok: false, code: "transport_error" }, { ok: false, code: "transport_error" },
      { ok: true, bodyText: "通知" }, { ok: false, code: "transport_error" }, { ok: false, code: "timeout" },
    ]);
    await closed.promise;
    const reply = await send(post(origin + "/err"));
    expect(reply).toMatchObject({ ok: false, code: "http_error", status: 403 });
    expect(JSON.stringify(reply)).not.toContain("private-response-fixture");
  }, 5000);
});

const epoch = 1_800_000_000_000;
const pFile = "push-privacy-state.json";
const pState = (privateTopicIds: string[], privateTicketIds: string[]) => ({ version: 1, privateTopicIds, privateTicketIds, updatedAt: epoch });
const pTopic = (id: string, x: Partial<TopicSummary> = {}): TopicSummary => ({ id, conversationId: 1, title: "Build", createdAt: epoch, updatedAt: epoch, ...x });
const pTicket = (id: string, x: Partial<TicketCardView> = {}): TicketCardView => ({
  id, title: "Build", role: "builder", roleLabel: "Builder", status: "running",
  envId: "local", workspaceDir: "/work", createdAt: epoch, updatedAt: epoch, ...x,
});
type HCall = NonNullable<ChatDisplayItem["toolCalls"]>[number];
const hCall = (x: Partial<HCall> = {}): HCall => ({ id: "call-1", name: "read", argsSummary: "", ...x });

function privFix(maxEntries?: number) {
  const stateDir = useTempDir("kulo-push-privacy-");
  const onPersist = vi.fn();
  const options = { stateDir, maxEntries, now: () => epoch, onPersist };
  const file = path.join(stateDir, pFile);
  const read = () => JSON.parse(fs.readFileSync(file, "utf8")) as { privateTopicIds: string[]; privateTicketIds: string[] };
  return { t: new PushPrivacyTracker(options), file, options, onPersist, read };
}

describe("push privacy measurements, provenance, LRU, and atomic persistence", () => {
  it("recognizes health terms/units and tracks user/tool/metadata/topic/ticket provenance", () => {
    const port: PushPrivacyPort = privFix().t;
    const pos = [
      "Apple Health", "apple_health", "Health-Kit", "kulo_apple_health", "HKWorkoutSession", "HKCategorySample",
      "HKQuantityType", "HEALTH", "BPM", "HRV", "SpO2", "VO2", "sleep", "workouts", "blood pressure", "heart rate",
      "body fat", "步数", "心率", "血氧", "血压", "睡眠", "体脂", "体重", "呼吸频率", "健康", "千卡", "卡路里",
      "12,300步", "73次／分", "73 次/分", "72公斤", "72 千克", "消耗 420 大卡", "大卡", "早上称是 128.6 斤", "120斤",
      "step-count", "14k walking steps", "steps: 16,000", '{"metric": "steps"}', "Your weight today", "weighed in",
      "Pulse", "body mass", "oxygen saturation", "blood oxygen", "breathing rate", "beats per minute", "resting heart",
      "heart-rate variability", "slept", "calories", "active energy", "basal energy", "exercise minutes", "standing minutes",
      "flights climbed", "walking distance", "SpO₂", "VO₂", "运动时长", "锻炼分钟", "站立分钟", "静息脉搏", "呼吸率",
      "耗氧量", "步行距离", "爬楼", "基础代谢", "活动能量", "68 kg", "170 pounds", "120 mmHg", "58 beats/min",
      "16 breaths / min", "39 ml/kg/min", ...APPLE_HEALTH_BODY_METRICS,
      ...APPLE_HEALTH_DAILY_METRIC_KEYS.filter((k) => k !== "steps"),
    ];
    for (const s of pos) expect([mentionsHealth(undefined, "", s), port.mentionsHealth(s)], s).toEqual([true, true]);
    const neg = ["Next steps", "Deployment steps are ready", "Step 3 is a rebuild.", "61.73", "斤斤计较", "请查看下一步", "Staging is healthy", "8 files", "steps", ""];
    for (const s of neg) expect(mentionsHealth(undefined, s), s).toBe(false);
    expect(mentionsHealth()).toBe(false);

    const f1 = privFix();
    const u1 = { id: 1, role: "user", text: "62.5 kg" } as const;
    const u2 = { id: 2, role: "user", text: "Review the deployment steps" } as const;
    const rep = { id: 3, role: "assistant", text: "Confirmed" } as const;
    expect([
      f1.t.observeTopicView("build", [u1, u2, rep]),
      f1.t.observeTopicView("metrics", [u2, u1, rep]),
      f1.t.observeTopicView("metrics", [u2, rep]),
    ]).toEqual([false, true, false]);
    expect(f1.onPersist).toHaveBeenCalledTimes(1);

    const f2 = privFix();
    const hist = [
      hCall({ name: "KULO_APPLE_HEALTH" }), hCall({ id: "tool:kulo_apple_health:4" }),
      hCall({ argsSummary: '{"dataSource":"apple-health","sample":"private fixture"}' }),
      { ...hCall(), arguments: { dataSource: "apple-health" } },
      hCall({ argsSummary: "kulo_apple_health" }), hCall({ actionSummary: "Read sleep totals" }),
      hCall({ result: { text: '{"dataSource":"apple-health","sample":61.73}', isError: false } }),
      hCall({ result: { text: "66 bpm", isError: false } }),
      hCall({ result: { text: "61.73", isError: false, details: { dataSource: "apple-health" } } }),
    ];
    const flw: ChatDisplayItem = { id: 2, role: "user", text: "Any updates?" };
    hist.forEach((c, i) => expect(f2.t.observeTopicView("h-" + i, [{ id: 1, role: "assistant", text: "", toolCalls: [hCall(), c] }, flw])).toBe(true));
    expect(f2.t.observeTopicView("meta", [{ ...flw, meta: { dataSource: "apple-health" } }, flw])).toBe(true);
    const live: Array<LiveStreamState["activeTools"][number]> = [
      { callId: "t2", name: "kulo_apple_health" }, { callId: "kulo_apple_health#2", name: "read" },
      { callId: "t2", name: "read", outputTail: '{"dataSource":"apple-health"}' },
      { callId: "t2", name: "read", outputTail: "Your weight is 128 斤" },
      { callId: "t2", name: "read", argsSummary: '{"dataSource":"apple-health"}' },
      { callId: "t2", name: "read", output: { dataSource: "apple-health" } },
    ];
    live.forEach((a, i) => expect(f2.t.observeTopicView("l-" + i, [], { activeTools: [{ name: "read", callId: "1" }, a] })).toBe(true));
    const ordCall = hCall({ argsSummary: "deployment steps", result: { text: "61.73", isError: false } });
    expect(f2.t.observeTopicView("ord", [{ ...flw, meta: { dataSource: "manual" }, toolCalls: [ordCall] }], { activeTools: [{ callId: "c", name: "build" }] })).toBe(false);
    expect(f2.read()).toEqual(pState([...hist.map((_, i) => "h-" + i), "meta", ...live.map((_, i) => "l-" + i)], []));

    const f3 = privFix();
    expect([
      f3.t.observeTicket(pTicket("before", { originTopicId: "one" })),
      f3.t.observeTicket(pTicket("moved", { originTopicId: "one" })),
      f3.t.observeTicket(pTicket("moved", { originTopicId: "other" })),
    ]).toEqual([false, false, false]);
    const tops = [pTopic("one", { title: "心率" }), pTopic("two", { lastMessagePreview: "128.6 斤" }), pTopic("other")];
    expect([f3.t.observeTopics(tops), f3.t.observeTopics(tops)]).toEqual([true, false]);
    expect(f3.read()).toEqual(pState(["one", "two"], ["before"]));
    expect([
      f3.t.observeTicket(pTicket("after", { originTopicId: "two" })),
      f3.t.observeTicket(pTicket("root-child")),
      f3.t.markTopicPrivate("root"),
    ]).toEqual([true, false, true]);
    expect(f3.onPersist).toHaveBeenCalledTimes(3);
    const cold = new PushPrivacyTracker(f3.options);
    expect([f3.read().privateTicketIds, cold.isTicketPrivate("before"), cold.isTicketPrivate("unobserved"), f3.t.isTicketPrivate("moved")])
      .toEqual([["before", "after", "root-child"], true, true, false]);

    const t4 = privFix().t;
    const r = { state: "progress", summary: "Update", at: epoch } as const;
    const flds: Partial<TicketCardView>[] = [
      { title: "64 bpm" }, { userSummary: "睡眠" }, { latestReport: { ...r, summary: "active energy" } },
      { latestReport: { ...r, question: "心率是多少？" } }, { waiting: { since: epoch, reason: "user", detail: "体重" } },
    ];
    flds.forEach((x, i) => {
      expect([t4.observeTicket(pTicket("t-" + i, x)), t4.observeTicket(pTicket("t-" + i)), t4.isTicketPrivate("t-" + i)]).toEqual([true, false, true]);
    });
    expect([t4.isTopicPrivate("root"), t4.isTicketPrivate("ordinary")]).toEqual([false, false]);
  });

  it("enforces 2000-entry LRU, local caps, atomic O_EXCL/fsync/O_NOFOLLOW I/O, reload/reset, and symlinks", () => {
    const f = privFix();
    const tops = Array.from({ length: 2_000 }, (_, n) => pTopic("topic-" + n, { title: "心率" }));
    for (let n = 0; n <= 2_000; n++) f.t.observeTicket(pTicket("ticket-" + n, { originTopicId: "origin" }));
    f.t.observeTopics([...tops, pTopic("origin", { title: "心率" })]);
    expect(f.read()).toEqual(pState([...tops.slice(1).map((t) => t.id), "origin"], Array.from({ length: 2_000 }, (_, i) => "ticket-" + (i + 1))));
    const c0 = new PushPrivacyTracker(f.options);
    expect([c0.isTopicPrivate("topic-0"), c0.isTicketPrivate("ticket-0"), c0.isTicketPrivate("ticket-1"), f.t.isTicketPrivate("ticket-0")])
      .toEqual([false, false, true, true]);
    expect(f.onPersist).toHaveBeenCalledTimes(1);

    const cap = privFix(2);
    const repl = JSON.stringify(pState(["a", "b", "c"], ["x", "y", "z"]));
    fs.writeFileSync(cap.file, repl);
    cap.t.reloadFromDisk();
    expect([cap.t.isTopicPrivate("a"), cap.t.isTopicPrivate("b"), cap.t.isTicketPrivate("x"), cap.t.isTicketPrivate("z"), fs.readFileSync(cap.file, "utf8")])
      .toEqual([false, true, false, true, repl]);
    expect(cap.onPersist).not.toHaveBeenCalled();

    const lru = privFix(3);
    for (const x of ["a", "b", "c"]) {
      lru.t.markTopicPrivate(x);
      lru.t.markTicketPrivate(x);
    }
    const bef = fs.readFileSync(lru.file, "utf8");
    expect([lru.t.isTopicPrivate("a"), lru.t.markTopicPrivate("b"), lru.t.isTicketPrivate("c"), lru.t.markTicketPrivate("b"), fs.readFileSync(lru.file, "utf8")])
      .toEqual([true, false, true, false, bef]);
    lru.t.markTopicPrivate("d");
    lru.t.markTicketPrivate("d");
    expect([lru.read(), lru.t.isTopicPrivate("c"), lru.t.isTicketPrivate("a")]).toEqual([pState(["a", "b", "d"], ["c", "b", "d"]), false, false]);

    const one = privFix(1);
    expect([one.t.markTopicPrivate("a"), one.t.observeTopics([pTopic("b", { title: "心率" }), pTopic("a", { title: "心率" })])]).toEqual([true, false]);
    expect(one.onPersist).toHaveBeenCalledTimes(1);

    const exp = privFix(2);
    for (const x of ["first", "second", "third"]) exp.t.observeTicket(pTicket(x, { originTopicId: "src" }));
    exp.t.markTopicPrivate("src");
    exp.t.markTicketPrivate("direct");
    exp.t.reloadFromDisk();
    expect([exp.t.isTicketPrivate("direct"), exp.t.isTicketPrivate("first"), exp.read().privateTicketIds]).toEqual([true, true, ["third", "direct"]]);
    expect(exp.onPersist).toHaveBeenCalledTimes(2);

    const io = privFix();
    const open = vi.spyOn(fs, "openSync");
    const sync = vi.spyOn(fs, "fsyncSync");
    const ren = vi.spyOn(fs, "renameSync");
    io.t.markTopicPrivate("first");
    const [tmp, flags, mode] = open.mock.calls.find(([n]) => String(n).endsWith(".tmp"))!;
    expect([Number(flags) & fs.constants.O_EXCL, mode, ren.mock.calls[0]]).toEqual([fs.constants.O_EXCL, 0o600, [tmp, io.file]]);
    expect(sync.mock.invocationCallOrder[0]).toBeLessThan(ren.mock.invocationCallOrder[0]!);
    const fd = fs.openSync(io.file, "r");
    try {
      io.t.markTicketPrivate("second");
      expect([JSON.parse(fs.readFileSync(fd, "utf8")), io.read()]).toEqual([pState(["first"], []), pState(["first"], ["second"])]);
    } finally {
      fs.closeSync(fd);
    }
    expect([fs.statSync(io.file).mode & 0o777, fs.readdirSync(io.options.stateDir)]).toEqual([0o600, [pFile]]);
    open.mockClear();
    io.t.reloadFromDisk();
    const rf = Number(open.mock.calls.find(([n]) => n === io.file)?.[1]);
    expect([rf & fs.constants.O_NOFOLLOW, rf & fs.constants.O_NONBLOCK]).toEqual([fs.constants.O_NOFOLLOW, fs.constants.O_NONBLOCK]);
    vi.restoreAllMocks();

    const retry = privFix();
    retry.t.markTopicPrivate("first");
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw new Error("private fixture body");
    });
    expect(() => retry.t.observeTicket(pTicket("second", { title: "体重" }))).toThrowError(/^Could not persist push privacy state$/);
    expect([retry.t.isTicketPrivate("second"), retry.read(), fs.readdirSync(retry.options.stateDir)]).toEqual([true, pState(["first"], []), [pFile]]);
    expect([retry.t.observeTicket(pTicket("second")), retry.read()]).toEqual([true, pState(["first"], ["second"])]);
    expect(retry.onPersist).toHaveBeenCalledTimes(2);

    const rl = privFix();
    rl.t.reset();
    expect(fs.existsSync(rl.file)).toBe(false);
    rl.t.observeTicket(pTicket("old", { originTopicId: "src" }));
    rl.t.observeTicket(pTicket("derived", { originTopicId: "rep" }));
    rl.t.markTopicPrivate("init");
    fs.writeFileSync(rl.file, JSON.stringify(pState(["rep"], ["rep-t"])));
    rl.t.reloadFromDisk();
    expect([
      rl.t.isTopicPrivate("init"), rl.t.isTopicPrivate("rep"), rl.t.isTicketPrivate("rep-t"),
      rl.t.isTicketPrivate("derived"), new PushPrivacyTracker(rl.options).isTicketPrivate("derived"),
    ]).toEqual([false, true, true, true, true]);
    fs.unlinkSync(rl.file);
    rl.t.reloadFromDisk();
    expect([rl.t.isTopicPrivate("rep"), rl.t.isTicketPrivate("rep-t"), fs.existsSync(rl.file)]).toEqual([false, false, false]);
    rl.t.observeTicket(pTicket("child", { originTopicId: "src" }));
    rl.t.reset();
    rl.t.markTopicPrivate("src");
    expect([rl.t.isTicketPrivate("child"), rl.t.isTicketPrivate("old")]).toEqual([false, false]);
    rl.t.markTicketPrivate("dir");
    rl.t.reset();
    expect(rl.read()).toEqual(pState([], []));

    const out = privFix();
    for (const k of ["src", "listed", "untouched"]) out.t.markTopicPrivate(k);
    out.t.markTicketPrivate("task");
    fs.writeFileSync(out.file, "{");
    out.t.reloadFromDisk();
    out.t.observeTicket(pTicket("child", { originTopicId: "src" }));
    out.t.observeTopicView("src", [{ id: 1, role: "user", text: "61.73" }]);
    out.t.observeTopics([pTopic("listed", { lastMessagePreview: "61.73" })]);
    out.t.observeTicket(pTicket("task", { userSummary: "61.73" }));
    fs.writeFileSync(out.file, JSON.stringify(pState([], [])));
    out.t.reloadFromDisk();
    expect([out.read(), out.t.isTopicPrivate("untouched")]).toEqual([pState(["src", "listed"], ["child", "task"]), false]);

    const sym = privFix();
    const other = path.join(sym.options.stateDir, "target");
    const valid = JSON.stringify(pState([], []));
    fs.writeFileSync(other, valid);
    fs.symlinkSync(other, sym.file);
    sym.t.reloadFromDisk();
    expect([sym.t.isTicketPrivate("unlabeled"), sym.t.markTicketPrivate("new"), fs.lstatSync(sym.file).isSymbolicLink()]).toEqual([true, false, true]);
    expect(sym.onPersist).not.toHaveBeenCalled();
    sym.t.reset();
    expect([fs.lstatSync(sym.file).isFile(), fs.readFileSync(other, "utf8")]).toEqual([true, valid]);
  });

  it.each([
    "private fixture invalid JSON",
    JSON.stringify({ ...pState([], []), version: 2 }),
    JSON.stringify({ ...pState([], []), privateTicketIds: [1] }),
    JSON.stringify({ ...pState([], []), updatedAt: null }),
  ])("fails closed on corrupt state #%# without overwriting", (raw) => {
    const { options, file, onPersist, read } = privFix();
    fs.writeFileSync(file, raw);
    const t = new PushPrivacyTracker(options);
    expect([
      t.isTopicPrivate("unlabeled"), t.isTicketPrivate("unknown"), t.markTopicPrivate("new"),
      t.observeTicket(pTicket("derived", { originTopicId: "restored" })),
      t.observeTicket(pTicket("late", { title: "78 bpm" })),
    ]).toEqual([true, true, false, false, false]);
    t.observeTopicView("stream", [], { activeTools: [{ name: "kulo_apple_health", callId: "read" }] });
    t.observeTopics([pTopic("listed", { lastMessagePreview: "128.6斤" })]);
    t.reloadFromDisk();
    expect(fs.readFileSync(file, "utf8")).toBe(raw);
    expect(onPersist).not.toHaveBeenCalled();
    fs.writeFileSync(file, JSON.stringify(pState(["restored"], [])));
    t.reloadFromDisk();
    expect([t.isTopicPrivate("restored"), t.isTopicPrivate("unlabeled"), read()])
      .toEqual([true, false, pState(["restored", "new", "stream", "listed"], ["derived", "late"])]);
    fs.writeFileSync(file, raw);
    t.reloadFromDisk();
    expect(t.isTicketPrivate("unknown")).toBe(true);
    t.reset();
    expect(t.isTicketPrivate("unknown")).toBe(false);
    expect(onPersist).toHaveBeenCalledTimes(2);
  });
});
