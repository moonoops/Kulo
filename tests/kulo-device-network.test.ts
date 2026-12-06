import fs from "node:fs";
import type os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as envMod from "@kulo/env";
import { filterDeviceIps, normalizeDeviceIp, type DeviceSystemInfo } from "@kulo/protocol";
import {
  createDeviceIpCollector as mkCol, fallbackNetworkInterfaces as fbIfs,
  parseDarwinNetworkInterfaces as parseDar, parseLinuxNetworkInterfaces as parseLin,
  parseWindowsNetworkInterfaces as parseWin, selectDeviceNetworkIps as selIps,
} from "../packages/env/src/device-network.js";
import { DeviceInterconnectionManager, parseDeviceInfo } from "../packages/hub/src/devices.js";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import {
  fetchVertexPublicModels as fetchV, parseVertexModelLifecycle as parseLife,
  parseVertexPreviewModels as parsePrev, vertexPreviewDocumentUrls as prevUrls,
} from "../packages/hub/src/vertex-public-catalog.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { stubEnv, useTempDir } from "./helpers/temp-env.js";
import {
  vertexLifecycleHtml as lifeHtml, vertexPreviewDetailHtml as detHtml,
  vertexPreviewOverviewHtml as ovHtml, vertexPublicCatalogDocuments as catDocs,
} from "./helpers/vertex-public-catalog.js";

const V = "2001:db8:";
const TS = "fd7a:115c:a1e0:";
const P2P = "8051<UP,POINTOPOINT,RUNNING,MULTICAST>";
const i4 = (ip: string, m = "0xffffff00") => `inet ${ip} netmask ${m}`;
const i6 = (ip: string, f = "autoconf secured", p = 64) => `inet6 ${ip} prefixlen ${p}${f ? ` ${f}` : ""}`;
const p2p4 = (ip: string, m = "0xffffffff") => `inet ${ip} --> ${ip} netmask ${m}`;
const darIf = (n: string, lns: string[], mtu = 1500, fl = "8863<UP,BROADCAST,RUNNING,MULTICAST>") =>
  `${n}: flags=${fl} mtu ${mtu}\n${lns.map((l) => `  ${l}`).join("\n")}`;

const darwin = [
  darIf("en0", [
    i4("10.0.0.10"), i6("fe80::123%en0", "secured"), i6(`${V}10:1::99`, "autoconf temporary"),
    i6(`${V}10:1::98`, "dynamic"), i6(`${V}10:1::10`), i6("fd00:db8:1::10"),
    i6(`${V}10:2::10`, "deprecated"), i6(`${V}10:3::10`, "tentative"), "status: active",
  ]),
  darIf("en8", [i4("10.0.0.20"), i6(`${V}10:1::20`), "status: active"]),
  darIf("en9", [i4("192.168.9.10"), "status: inactive"]),
  darIf("awdl0", [i6("fd00:db8:1::40", ""), "status: active"]),
  darIf("utun4", [p2p4("198.18.0.1", "0xfffe0000"), i6("fd00:6152::1", "")], 4000, P2P),
  darIf("utun5", [p2p4("100.100.1.10"), i6(`${TS}:10`, "", 48), i6("fe80::5%utun5", "")], 1280, P2P),
  darIf("utun6", [p2p4("100.70.1.9")], 1280, P2P),
].join("\n");

const ifAddr = (address: string): os.NetworkInterfaceInfo => {
  const v6 = address.includes(":");
  return {
    address, netmask: "", family: v6 ? "IPv6" : "IPv4", mac: "00:00:00:00:00:00",
    internal: false, cidr: `${address}/${v6 ? 64 : 24}`, ...(v6 ? { scopeid: 0 } : {}),
  } as os.NetworkInterfaceInfo;
};
const lin = (ifname: string, addr_info: unknown[] = [], x: Record<string, unknown> = {}) =>
  ({ ifname, link_type: "ether", flags: ["UP", "LOWER_UP"], operstate: "UP", addr_info, ...x });
const linUp = (n: string, a: unknown[] = [], x: Record<string, unknown> = {}) =>
  lin(n, a, { flags: ["UP"], operstate: undefined, ...x });
const la = (local: string, prefixlen = 64, x: Record<string, unknown> = {}) => ({ local, prefixlen, ...x });
const ad = (name: string, index: number, physical: boolean, up: boolean, description?: string) =>
  ({ name, index, physical, up, ...(description ? { description } : {}) });
const wa = (index: number, address: string, x: Record<string, unknown> = {}) => ({
  index, address, prefixLength: address.includes(":") ? 64 : 24,
  state: "Preferred", suffixOrigin: "Manual", skipAsSource: false, ...x,
});
const devInfo = (ips: string[]): DeviceSystemInfo =>
  ({ hostname: "test-mac", platform: "darwin", arch: "arm64", release: "t", cpu: "t", memoryBytes: 8e9, ips });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("shareable device IP addresses", () => {
  it("retains LAN/Tailscale IPv4 and global/ULA IPv6 and deduplicates IPv6", () => {
    const ok = ["10.0.0.10", "172.16.3.4", "192.168.1.2", "100.100.1.10", `${V}10:1::1`, "fd00:db8:1::1", `${TS}:10`];
    expect(ok.map(normalizeDeviceIp)).toEqual(ok);
    const raw = ["FD7A:115C:A1E0:0000:0000:0000:0000:0010", `${TS}:10`, "10.0.0.10", "10.0.0.10", "fe80::1"];
    expect(filterDeviceIps(raw)).toEqual([`${TS}:10`, "10.0.0.10"]);
  });

  it.each([
    "127.0.0.1", "0.0.0.0", "169.254.1.2", "198.18.0.1", "198.19.255.1", "224.0.0.1",
    "255.255.255.255", "256.1.1.1", "::", "::1", "fe80::1", "fe90::1", "febf::1",
    "ff02::1", "fec0::1", "fe80::1%en0", "::ffff:127.0.0.1", "not-an-ip", "fd00:::1", "fd00::1/path",
  ])("excludes non-shareable %s", (ip) => expect(normalizeDeviceIp(ip)).toBeUndefined());
});

describe("device network collection & filtered view", () => {
  it.each([
    ["Darwin LAN+TS", darwin, [
      "10.0.0.10", `${V}10:1::10`, "fd00:db8:1::10", "10.0.0.20", `${V}10:1::20`, "100.100.1.10", `${TS}:10`,
    ]],
    ["Darwin v6", darIf("en0", [
      i6(`${V}1::1`, "secured"), i6(`${V}2::1`, "detached"), i6(`${V}3::1`, "duplicated"), "status: active",
    ]), [`${V}1::1`]],
    ["Darwin bridge", [
      darIf("en0", ["status: active"]),
      darIf("bridge0", ["member: en0 flags=3<LEARNING,DISCOVER>", i4("192.168.20.1"), "status: active"]),
      darIf("bridge100", ["member: vmenet0 flags=3<LEARNING,DISCOVER>", i4("192.168.64.1"), "status: active"]),
    ].join("\n"), ["192.168.20.1"]],
    ["Darwin temp v6", darIf("en0", [
      i6(`${V}1::1`, "autoconf temporary"), i6(`${V}1::2`, "autoconf temporary"),
      i6(`${V}1::3`, "autoconf secured deprecated"), "status: active",
    ]), [`${V}1::1`]],
  ] as const)("parses %s", (_l, raw, exp) => expect(selIps(parseDar(raw))).toEqual([...exp]));

  it.each([
    ["Linux flags+TS", [
      lin("enp2s0", [
        la("192.168.1.4", 24), la(`${V}1::4`, 64, { mngtmpaddr: true, flags: ["mngtmpaddr", "stable-privacy"] }),
        la(`${V}1::5`, 64, { temporary: true }), la(`${V}2::4`, 64, { deprecated: true }),
        la(`${V}3::4`, 64, { preferred_life_time: 0 }), la(`${V}4::4`, 64, { tentative: true }),
        la(`${V}5::4`, 64, { dadfailed: true }), la("fd00:db8::4"),
      ], { ifindex: 2 }),
      linUp("docker0", [la("172.17.0.1", 16)]),
      linUp("veth123", [la("10.1.0.2", 24)], { linkinfo: { info_kind: "veth" } }),
      linUp("wg0", [la("10.50.0.2", 24)], { link_type: "none", linkinfo: { info_kind: "wireguard" } }),
      lin("tailscale0", [la("100.100.1.4", 32), la(`${TS}:4`, 128)], {
        link_type: "none", flags: ["UP", "POINTOPOINT"], operstate: "UNKNOWN",
      }),
      lin("eth9", [la("10.99.0.2", 24)], { flags: ["UP"], operstate: "DOWN" }),
    ], ["192.168.1.4", `${V}1::4`, "fd00:db8::4", "100.100.1.4", `${TS}:4`]],
    ["Linux phys bridge", [
      linUp("br0", [la("192.168.20.1", 24)], { ifindex: 5, linkinfo: { info_kind: "bridge" } }),
      linUp("enp3s0", [], { master: "br0" }),
      linUp("br1", [la("192.168.30.1", 24)], { linkinfo: { info_kind: "bridge" } }),
    ], ["192.168.20.1"]],
    ["Linux container", [
      lin("eth0", [la("172.20.0.2", 16)], { linkinfo: { info_kind: "veth" } }),
      lin("veth123", [la("172.20.0.1", 16)], { linkinfo: { info_kind: "veth" } }),
    ], ["172.20.0.2"]],
    ["Linux VM bridge", [
      lin("br0", [la("192.168.64.1", 24)], { ifindex: 5, linkinfo: { info_kind: "bridge" } }),
      lin("enp3s0", [], { flags: ["UP"], operstate: "DOWN", master: "br0" }),
      lin("tap0", [], { master: "br0", linkinfo: { info_kind: "tun" } }),
      lin("veth123", [], { master: "br0", linkinfo: { info_kind: "veth" } }),
    ], []],
  ] as const)("parses %s", (_l, data, exp) => expect(selIps(parseLin(JSON.stringify(data)))).toEqual([...exp]));

  it("parses Windows, handles fallback/cache/errors, and filters device views", () => {
    const tmp = {
      adapters: [ad("Ethernet", 1, true, true)],
      addresses: [wa(1, `${V}1::1`, { suffixOrigin: "Random" }), wa(1, `${V}1::2`, { suffixOrigin: "Random" })],
    };
    const full = {
      adapters: [
        ad("Wi-Fi", 5, true, true), ad("Ethernet 2", 6, true, false),
        ad("vEthernet (Default Switch)", 7, false, true), ad("Tailscale", 8, false, true, "Tailscale Tunnel"),
      ],
      addresses: [
        wa(5, "192.168.1.5", { suffixOrigin: "Dhcp" }), wa(5, `${V}1::5`, { suffixOrigin: "Link" }),
        wa(5, `${V}1::6`, { suffixOrigin: "Random" }), wa(5, "fd00::5", { state: "Deprecated" }),
        wa(5, "fd01::5", { skipAsSource: true }), wa(6, "10.0.0.6", { suffixOrigin: "Dhcp" }),
        wa(7, "172.20.0.1"), wa(8, "100.100.1.5", { prefixLength: 32 }), wa(8, `${TS}:5`, { prefixLength: 128 }),
      ],
    };
    const snap = {
      en0: [ifAddr("10.0.0.5"), ifAddr("fe80::1"), ifAddr(`${V}1::5`), ifAddr(`${V}1::6`)],
      awdl0: [ifAddr("fd00::5")], utun4: [ifAddr("198.18.0.1")],
      utun5: [ifAddr("100.100.1.5"), ifAddr(`${TS}:5`)], utun6: [ifAddr("100.70.1.5")],
    };
    const fail = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    const fb = mkCol({ platform: "darwin", interfaces: () => snap, run: vi.fn(fail("ENOENT")) });
    const lFb = fbIfs("linux", { eth0: [ifAddr("10.0.0.2")], docker0: [ifAddr("172.17.0.1")], tun0: [ifAddr("10.50.0.2")] });
    expect([selIps(parseWin(JSON.stringify(tmp))), selIps(parseWin(JSON.stringify(full))), fb(), selIps(lFb)]).toEqual([
      [`${V}1::1`], ["192.168.1.5", `${V}1::5`, "100.100.1.5", `${TS}:5`],
      ["10.0.0.5", `${V}1::5`, "100.100.1.5", `${TS}:5`], ["10.0.0.2"],
    ]);

    let cur = { en0: [ifAddr("10.0.0.10")] };
    let now = 1_000;
    const run = vi.fn(() => darwin);
    const cached = mkCol({ platform: "darwin", interfaces: () => cur, run, now: () => now });
    cached().push("bad-caller-mutation");
    expect([cached().includes("bad-caller-mutation"), run.mock.calls.length]).toEqual([false, 1]);
    cur = { en0: [ifAddr("10.0.0.11")] };
    cached();
    now += 15_001;
    cached();
    expect(run).toHaveBeenCalledTimes(3);
    expect(() => mkCol({ platform: "linux", interfaces: () => ({}), run: () => "bad" })()).toThrow(SyntaxError);
    expect(mkCol({ platform: "linux", interfaces: () => ({ eth0: [ifAddr("10.0.0.2")] }), run: fail("ETIMEDOUT") })())
      .toEqual(["10.0.0.2"]);

    const collect = vi.spyOn(envMod, "collectDeviceSystemInfo").mockReturnValue(
      devInfo(["10.0.0.10", "fd00:db8:1::1", `${V}10::1`, "100.100.1.10", `${TS}:1`]),
    );
    const env = new envMod.EnvManager({ enableLocal: false });
    const mgr = new DeviceInterconnectionManager(useTempDir("kulo-net-view-"), env);
    const vw = (o = "http://127.0.0.1:7788") => mgr.view(7788, o);
    expect([vw().devices[0]?.info?.ips.length, vw().hubUrls]).toEqual([5, [
      "http://10.0.0.10:7788", "http://100.100.1.10:7788",
      "http://[fd00:db8:1::1]:7788", `http://[${V}10::1]:7788`, `http://[${TS}:1]:7788`,
    ]]);
    collect.mockReturnValue(devInfo(["192.168.2.20", "fd22::20"]));
    expect([vw().devices[0]?.info?.ips, vw().hubUrls])
      .toEqual([["192.168.2.20", "fd22::20"], ["http://192.168.2.20:7788", "http://[fd22::20]:7788"]]);
    collect.mockReturnValue(devInfo(["10.0.0.196"]));
    expect([vw("http://198.18.0.1:7788").hubUrls, vw("not-a-url").hubUrls, vw("https://kulo.example.test").hubUrls])
      .toEqual([["http://10.0.0.196:7788"], ["http://10.0.0.196:7788"], ["https://kulo.example.test", "http://10.0.0.196:7788"]]);

    mgr.setEnabled(true);
    const leg = devInfo(["10.23.0.8", "FE80::1", "198.18.0.1", "fd00::8", "fd00:0:0:0:0:0:0:8", "::1"]);
    expect(parseDeviceInfo(leg).ips).toEqual(["10.23.0.8", "fd00::8"]);
    const inv = mgr.createInvitation({ hubUrl: "http://10.0.0.196:7788" }).inviteToken;
    const paired = mgr.pair({ inviteToken: inv, info: leg });
    const list = vi.spyOn(env, "listEnvs").mockReturnValue([
      makeEnvDescriptor({
        id: paired.deviceId, name: paired.name, kind: "reverse-ws",
        rootDir: paired.rootDir, capabilities: ["fs"], info: leg,
      }),
    ]);
    expect(vw().devices[1]?.info?.ips).toEqual(["10.23.0.8", "fd00::8"]);
    const save = vi.spyOn(fs, "renameSync");
    vw();
    list.mockReturnValue([]);
    expect([save.mock.calls.length, vw().devices[1]?.info?.ips]).toEqual([0, ["10.23.0.8", "fd00::8"]]);
    list.mockReturnValue([
      makeEnvDescriptor({
        id: "legacy-env", name: "legacy", kind: "reverse-ws", platform: "linux", arch: "x64",
        rootDir: "/tmp", capabilities: ["fs"], info: devInfo(["192.168.1.5", "febf::1", "198.19.0.1"]),
      }),
    ]);
    expect(vw().devices.find((d) => d.id === "legacy-env")?.info?.ips).toEqual(["192.168.1.5"]);
  });
});

describe("Vertex public model directory", () => {
  const now = new Date("2026-11-16T12:00:00Z");
  const D = "https://docs.cloud.google.com";
  const GM = "/gemini-enterprise-agent-platform/models/";
  const htmlRes = (h: string, status = 200) => new Response(h, { status, headers: { "Content-Type": "text/html" } });
  const sig = (ms = 2000) => AbortSignal.timeout(ms);
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];

  beforeEach(() => stubEnv(Object.fromEntries([...proxyKeys, ...proxyKeys.map((k) => k.toLowerCase())].map((k) => [k, ""]))));

  it("parses lifecycle/preview docs, merges safely, fails closed, and isolates credentials", async () => {
    const parsed = parseLife(lifeHtml([
      { id: "gemini-4-carbon" }, { id: "gemini-current", replacement: "gemini-not-published-replacement" },
      { id: "gemini-expired", retired: "November 15, 2026" }, { id: "gemini-retired-today", retired: "November 16, 2026" },
      { id: "gemini-lower-bound", retired: "November 1, 2026 or later" }, { id: "gemini-future", released: "November 17, 2026" },
      { id: "gemini-3.8-live" }, { id: "gemini-3.8-flash-tts" }, { id: "gemini-embedding-2" },
      { id: "gemini-omni-1.2-flash" }, { id: "gemini-3.1-flash-image" },
    ], [{ id: "gemini-current" }, { id: "gemini-retired-section" }]), now);
    expect([parsed.models, [...parsed.retiredIds]]).toEqual([[
      { id: "gemini-4-carbon" }, { id: "gemini-lower-bound" },
      { id: "gemini-3.8-live", purpose: "live" }, { id: "gemini-3.8-flash-tts", purpose: "tts" },
      { id: "gemini-3.1-flash-image", purpose: "image" },
    ], ["gemini-expired", "gemini-retired-today", "gemini-current", "gemini-retired-section"]]);

    const evil = [
      `<a href="https://elsewhere.example${GM}gemini/evil">I</a>`,
      `<a href="https://user:password@docs.cloud.google.com${GM}gemini/credentialed">I</a>`,
      `<a href="javascript:alert(1)">I</a>`,
    ].join("");
    const ov = ovHtml(["3-1-pro", "3-1-pro#versions", "3-flash"]).replace("</div><h2>Gemma", `${evil}</div><h2>Gemma`);
    expect(prevUrls(ov).map((u) => u.href)).toEqual([`${D}${GM}gemini/3-1-pro?hl=en`, `${D}${GM}gemini/3-flash?hl=en`]);
    expect(() => prevUrls(ovHtml([]))).toThrow(/Preview/);
    expect(() => prevUrls(ovHtml(Array.from({ length: 25 }, (_, i) => `future-${i}`)))).toThrow(/上限/);

    const det = detHtml(["gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools*"], {
      contextWindow: 1_048_576, maxTokens: 65_536,
    });
    expect([
      parsePrev(det, now),
      parsePrev(detHtml(["gemini-future-preview"], { released: "November 17, 2026" }), now),
      parsePrev(detHtml(["gemini-omni-preview"]), now),
    ]).toEqual([[
      { id: "gemini-3.1-pro-preview", contextWindow: 1_048_576, maxTokens: 65_536 },
      { id: "gemini-3.1-pro-preview-customtools", contextWindow: 1_048_576, maxTokens: 65_536 },
    ], [], []]);
    expect(() => parsePrev(det.replace("Model ID", "Unknown field"), now)).toThrow(/Model ID/);
    expect(() => parsePrev(det.replaceAll("January 1, 2026", "recently"), now)).toThrow(/发布日期/);

    const docs = catDocs(["gemini-4-carbon", "gemini-4-hydrogen"], ["gemini-public-preview", "gemini-expired-preview"]);
    docs.set(
      `${GM}model-versions`,
      lifeHtml([{ id: "gemini-4-carbon" }, { id: "gemini-4-hydrogen" }], [{ id: "gemini-expired-preview" }]),
    );
    const seen: string[] = [];
    const merged = await fetchV(async (u) => {
      seen.push(u.href);
      const b = docs.get(u.pathname);
      if (!b) throw new Error("Unexpected page");
      return htmlRes(b);
    }, sig());
    expect([merged.map((m) => m.id), seen.length, seen.every((u) => u.startsWith(`${D}/`) && u.endsWith("?hl=en"))])
      .toEqual([["gemini-4-carbon", "gemini-4-hydrogen", "gemini-public-preview"], 3, true]);

    const basic = catDocs();
    const fetch503 = async (u: URL) =>
      u.pathname.endsWith("fixture-preview") ? htmlRes("Unavailable", 503) : htmlRes(basic.get(u.pathname)!);
    await expect(fetchV(fetch503, sig())).rejects.toThrow("HTTP 503");
    await expect(fetchV(async () => htmlRes("x".repeat(4 * 1024 * 1024 + 1)), sig())).rejects.toThrow(/大小限制/);
    const jsonRes = () => new Response("{}", { headers: { "Content-Type": "application/json" } });
    await expect(fetchV(async () => jsonRes(), sig())).rejects.toThrow(/HTML/);
    const cancelled = vi.fn();
    const slow = () => new Response(
      new ReadableStream({ start() {}, cancel: cancelled }),
      { headers: { "Content-Type": "text/html" } },
    );
    await expect(fetchV(async () => slow(), sig(40))).rejects.toThrow();
    expect(cancelled).toHaveBeenCalled();

    let gen = 0;
    const reqs: Array<{ url: URL; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
      reqs.push({ url, init });
      if (url.pathname.endsWith("model-versions")) gen++;
      return htmlRes(catDocs([`gemini-new-${gen}`]).get(url.pathname)!);
    });
    vi.stubGlobal("fetch", fetchMock);
    const req = {
      baseUrl: "https://aiplatform.googleapis.com/v1/projects/secret-project/locations/global",
      api: "google-vertex" as const, apiKey: "dummy-should-not-leave", signal: sig(),
    };
    expect((await fetchLiveProviderModels(req)).map((m) => m.id)).toContain("gemini-new-1");
    expect((await fetchLiveProviderModels(req)).map((m) => m.id)).toContain("gemini-new-2");
    for (const { url, init } of reqs) {
      const leak = /dummy-should-not-leave|secret-project|authorization|x-goog/i.test(JSON.stringify(init.headers));
      expect([url.origin, leak]).toEqual([D, false]);
      expect(init).toMatchObject({ cache: "no-store", redirect: "error" });
    }
    fetchMock.mockImplementation(async () => htmlRes("Unavailable", 503));
    await expect(fetchLiveProviderModels(req)).rejects.toThrow("HTTP 503");
  });

  it.each([
    "<table><tr><td>gemini-missing-body</td></tr></table>",
    '<div class="devsite-article-body"><table></table></div>',
    lifeHtml([{ id: "gemini-invalid-date", released: "recently" }]),
    lifeHtml([{ id: "gemini-invalid-date", retired: "soon" }]),
    lifeHtml([{ id: "gemini-no-longer-current", retired: "November 1, 2026" }]),
  ])("fails on incomplete lifecycle HTML", (h) => expect(() => parseLife(h, now)).toThrow(/Google 官方/));
});
