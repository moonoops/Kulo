import vm from "node:vm";
import { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAllowedPrivateModelIp, isPrivateLocalModelEndpoint, supportsKeylessLocalModel,
  unwrapIpv4MappedIpv6, type ClusterHubEndpoint, type DevicePeerConfig, type ExternalAgentBinding, } from "@kulo/protocol";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { modelFetch, retainEnvironmentProxy } from "../packages/hub/src/http-transport.js";
import { assertResolvedLocalModelEndpoint, LOCAL_KEYLESS_SYNTHETIC_API_KEY as SYN_KEY } from "../packages/hub/src/local-model-endpoint.js";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import { applySettingsBlockUpdate, hydrateSettingsFromConfig } from "../packages/hub/src/settings.js";
import { isLoopbackBaseUrl } from "../packages/hub/src/local-model-endpoint.js";
import { createPeerEndpointSelector, EndpointCooldownTracker as Cd, selectBestEndpoint as sel, type PeerRouteTarget } from "../packages/env/src/endpoint-selector.js";
import type { ExternalDriver, ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { connectGrok, detectGrok } from "../packages/env/src/external-agent-grok.js";
import { makeApiKeyCred, makePeerConfig } from "./helpers/domain-fixtures.js";
import { allToolResults, collectContextTools, createHubFixture, sendAndWait, textTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { createDeferred, registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const { pinnedFetch } = vi.hoisted(() => ({ pinnedFetch: vi.fn() }));
vi.mock("../packages/env/src/pinned-tls.js", () => ({ pinnedFetch }));

const OAI = "openai-completions" as const;
const OAI_U = "https://api.openai.com/v1";
const LAN_U = "http://192.168.1.50:8000/v1";
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);
const throwErr = (m: string | Error) => () => {
  throw typeof m === "string" ? new Error(m) : m;
};
const rejectErr = (m: string | Error) => async () => {
  throw typeof m === "string" ? new Error(m) : m;
};
const toHttp = (s: string) => (s.includes("://") ? s : `http://${s}`);

function memCreds() {
  const saved = new Map<string, unknown>();
  const store = { read: async (id: string) => saved.get(id), write: async (id: string, c: unknown) => saved.set(id, c),
    modify: async (id: string, fn: (c: unknown) => Promise<unknown>) => {
      const next = await fn(saved.get(id));
      if (next) saved.set(id, next);
      else saved.delete(id);
    }, delete: async (id: string) => saved.delete(id), list: async () => [...saved.keys()],
  };
  return { saved, store: store as never };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Local keyless model allowlist, DNS defense, proxy bypass, and registration", () => {
  it("enforces IPv4-mapped normalization, allowlist/blocklist, and DNS rebinding defense", async () => {
    for (const [inp, out] of [
      ["::ffff:127.0.0.1", "127.0.0.1"], ["[::ffff:7f00:1]", "127.0.0.1"], ["[::ffff:c0a8:132]", "192.168.1.50"],
    ] as const) eq(unwrapIpv4MappedIpv6(inp), out);
    const allowed = ["127.0.0.1:11434/v1", "[::1]:8000/v1", "[::ffff:127.0.0.1]:8000/v1", "192.168.1.50:8000/v1",
      "192.168.1.5:8080/v1", "172.16.0.9:8000/v1", "100.64.0.10:8000/v1", "[fd00::1]:8000/v1",
      "localhost:11434/v1", "sub.localhost:11434/v1", "localstation.local:8000/v1",
      "localstation.lan:8000/v1", "localstation:8000/v1",].map(toHttp);
    for (const u of allowed) {
      eq([isPrivateLocalModelEndpoint(u), supportsKeylessLocalModel(u, OAI),
        supportsKeylessLocalModel(u, "openai-responses"), supportsKeylessLocalModel(u, "anthropic-messages"),
      ], [true, true, true, false]);
    }
    const blocked = [OAI_U, "8.8.8.8:8000/v1", "metadata.google.internal/computeMetadata/v1",
      "instance-data.ec2.internal/latest/meta-data", "kubernetes.default.svc.cluster.local/api",
      "metadata/v1", "wpad/wpad.dat", "kubernetes/api", "169.254.169.254/latest/meta-data",
      "100.100.100.200/latest/meta-data", "0.0.0.0:8000/v1", "[::]:8000/v1", "[fe80::1]:8000/v1",
      "224.0.0.1:8000/v1", "255.255.255.255:8000/v1", "user:pass@192.168.1.50:8000/v1",
      "192.168.1.50:8000/v1?foo=bar", "ftp://192.168.1.50:8000/v1",
    ].map(toHttp);
    for (const u of blocked) eq([isPrivateLocalModelEndpoint(u), supportsKeylessLocalModel(u, OAI)], [false, false]);
    eq([isAllowedPrivateModelIp("100.100.100.200"), isAllowedPrivateModelIp("100.64.0.10"),
      isLoopbackBaseUrl(LAN_U), isLoopbackBaseUrl("http://100.64.0.10:8000/v1"),
      isLoopbackBaseUrl("http://169.254.169.254/v1"), isLoopbackBaseUrl(OAI_U),
    ], [false, true, true, true, false, false]);

    const dns = (addrs: string[]) => async () => addrs.map((address) => ({ address }));
    const lanUrl = "http://localstation.local:8000/v1";
    await expect(assertResolvedLocalModelEndpoint(lanUrl, dns(["192.168.1.50"]))).resolves.toBeUndefined();
    for (const [u, ips, pat] of [[lanUrl, ["169.254.169.254"], /非私有局域网|受保护/],
      [lanUrl, ["192.168.1.50", "1.1.1.1"], /非私有局域网|受保护/], [OAI_U, undefined, /私有局域网/],] as const) {
      await expect(assertResolvedLocalModelEndpoint(u, ips ? dns([...ips]) : undefined)).rejects.toThrow(pat);
    }
  });

  it("bypasses HTTP_PROXY for local endpoints and authenticates keyless LAN providers", async () => {
    const local = await createMockHttpServer({ "/v1/models": { data: [{ id: "inkling-4bit" }] }, "*": { ok: true } });
    let proxyHits = 0;
    const proxy = await createMockHttpServer(() => {
      proxyHits += 1;
      return { status: 502, body: "no" };
    });
    stubEnv({ HTTP_PROXY: proxy.origin, HTTPS_PROXY: proxy.origin, NO_PROXY: "" });
    registerCleanup(retainEnvironmentProxy());

    const res = await modelFetch(`${local.origin}/v1/chat/completions`, { method: "POST", body: "{}" });
    const disc = await fetchLiveProviderModels({ api: OAI, baseUrl: `${local.origin}/v1`, signal: AbortSignal.timeout(5_000) });
    eq([await res.json(), disc.map((m) => m.id), proxyHits], [{ ok: true }, ["inkling-4bit"], 0]);

    const stateDir = useTempDir("kulo-keyless-");
    const { saved, store } = memCreds();
    const mgr = new KuloProviderManager({ stateDir, credentials: store });
    const lanProv = { id: "api-lan", name: "LAN", api: OAI, baseUrl: LAN_U, authMode: "none" as const, models: [{ id: "inkling-4bit" }] };
    mgr.syncProviders({ ...resolveHubConfig().model, customProviders: [lanProv] }, {});
    eq([(await mgr.listCatalog()).find((p) => p.id === "api-lan")?.authenticated, saved.size], [true, 0]);
    const resolveKey = mgr.models.getProvider("api-lan")!.auth.apiKey!.resolve;
    const sig = new AbortController().signal;
    const real = makeApiKeyCred("sk-real", { KULO_API_KEY_ORIGIN: "http://192.168.1.50:8000" });
    eq([(await resolveKey({ ctx: {} as never, credential: undefined, signal: sig }))?.auth.apiKey,
      (await resolveKey({ ctx: {} as never, credential: real, signal: sig }))?.auth.apiKey,], [SYN_KEY, "sk-real"]);

    const doc = KuloSettingsDoc.definition.initial();
    hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir }));
    expect(() => applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      ...doc.model, customProviders: [{ ...lanProv, id: "api-pub", baseUrl: OAI_U }], })).toThrow(/免密模式/);
  });

  it("registers a local OpenAI server via Main Chat, syncs revisions, and saves keyless card", async () => {
    const local = await createMockHttpServer({
      "/v1/models": { data: [{ id: "inkling-4bit" }, { id: "text-embedding-3-small" }, { id: "whisper-large-v3" }] },
      "/v1/chat/completions": { id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] },
    });
    const baseUrl = `${local.origin}/v1`;
    let offered = false;
    let results: Array<{ name: string, isError: boolean, text: string }> = [];
    const fx = await createHubFixture({ prefix: "kulo-lreg-", provider: "local-reg", modelId: "main-m", enableLocalEnv: true,
      scripted: { provider: "local-reg", models: [{ id: "main-m", reasoning: true }] }, orchestrator: [
        toolTurn("tool_search", { query: "读取一下现在的模型和设备设置", limit: 3 }), toolTurn("kulo_settings_read", {}), (ctx) => {
          offered = collectContextTools(ctx).has("kulo_local_model_register");
          return toolTurn("kulo_local_model_register", { name: "LocalStation", base_url: baseUrl, verify_model_id: "inkling-4bit" });
        },
        toolTurn("kulo_settings_update", { block: "model", changes: JSON.stringify({ thinkingLevel: "medium" }), title: "t" }),
        (ctx) => {
          results = allToolResults(ctx).map((m) => ({ name: m.toolName, isError: Boolean(m.isError), text: toolResultText(m) }));
          return textTurn("ok");
        },],
    });
    const pm = new KuloProviderManager({ stateDir: fx.stateDir, credentials: memCreds().store });
    vi.spyOn(fx.hub, "discoverProviderModels").mockImplementation((r) => pm.discoverModels(r));
    vi.spyOn(fx.hub, "resolveModelMetadata").mockImplementation((r) => pm.resolveModelMetadata(r));

    await sendAndWait(fx.hub, "reg");
    const reg = results.find((r) => r.name === "kulo_local_model_register");
    const proposal = JSON.parse(reg!.text);
    eq([offered, reg?.isError, results.find((r) => r.name === "kulo_settings_update")?.isError], [true, false, false]);
    eq(fx.hub.connectionManager.redact(SYN_KEY), SYN_KEY);
    match(proposal, { status: "pending", requiresConfirmation: true });
    expect(fx.hub.discoverProviderModels).not.toHaveBeenCalled();
    const card = (await fx.hub.uiCards.snapshot(Number(fx.hub.rootConversation.id))).find(c => c.title === proposal.title)!;
    expect(JSON.stringify(card)).toContain(baseUrl);
    const run = vi.spyOn(fx.hub.modelConfiguration, "registerLocalProvider");
    await fx.hub.submitUiAction({ cardId: card.cardId, revision: card.revision, actionId: card.actions[0]!.id, values: {}, commandId: "approve-local" });
    expect(run).toHaveBeenCalledOnce();
    const parsed = await run.mock.results[0]!.value;
    match(parsed, { name: "LocalStation", authMode: "none", modelIds: ["inkling-4bit"], discoveredCount: 1, verification: { modelId: "inkling-4bit", ok: true } });

    const mc = fx.hub.modelConfiguration;
    const idem = await mc.registerLocalProvider({ name: "Renamed", baseUrl, commandId: "c-idem" });
    eq([idem.providerId, fx.hub.getSettingsView().blocks.model.value.customProviders?.length], [parsed.providerId, 1]);

    fx.hub.settingsAssistant.updateContext({ clientId: "w1", module: "models", active: true, hasUnsavedChanges: true, appearance: "dark" });
    await expect(fx.hub.settingsAssistant.registerLocalModel({ name: "B", baseUrl, commandId: "c-u" })).rejects.toThrow(/尚未保存/);
    await expect(mc.registerLocalProvider({ name: "P", baseUrl: OAI_U, commandId: "c-p" })).rejects.toThrow(/私有局域网/);

    const mb = fx.hub.getSettingsView().blocks.model;
    const cloud = { id: "api-cloud", name: "DS", preset: "deepseek", api: OAI, baseUrl: "https://api.deepseek.com/v1", models: [{ id: "deepseek-chat" }] };
    await fx.hub.updateSettingsBlock("model", mb.revision, { ...mb.value, customProviders: [...(mb.value.customProviders ?? []), cloud] });
    await expect(mc.registerLocalProvider({ providerId: "api-cloud", name: "H", baseUrl, commandId: "c-h" })).rejects.toMatchObject({ code: "model_provider_not_local" });

    const cReq = (d: { id: string, revision: number }, ex = {}) => ({ clientId: "card", draftId: d.id, expectedRevision: d.revision, ...ex });
    let d = await mc.prepare({ clientId: "card", name: "CardLocal", api: OAI, baseUrl });
    d = await mc.discover("card", d.revision, d.id);
    d = await mc.updateDraft(cReq(d, { provider: d.provider, selectedModelIds: ["inkling-4bit"] }));
    const tested = await mc.test(cReq(d, { modelId: "inkling-4bit", commandId: "ct1" }));
    const saved = await mc.save(cReq(tested.draft, { commandId: "cs1" }));
    eq([tested.verification.ok, saved.settings.blocks.model.value.customProviders?.find((p) => p.id === saved.providerId)?.authMode], [true, "none"]);
  });
});

describe("Peer endpoint selector & cooldown", () => {
  const pin = "a".repeat(64);
  const lan: PeerRouteTarget = { route: "lan", origin: "http://192.168.1.12:7788" };
  const direct: PeerRouteTarget = { route: "public", origin: "https://203.0.113.4:7790", spkiSHA256: pin };
  const relay: PeerRouteTarget = { route: "relay", origin: "https://relay.example:7790", relayNodeId: "gw", spkiSHA256: pin };
  const tail: PeerRouteTarget = { route: "tailscale", origin: "http://100.90.80.70:7788" };
  const [L, D, R, T] = [lan.origin, direct.origin, relay.origin, tail.origin];
  const prof = (hubUrl: string, ex: Partial<DevicePeerConfig> = {}) =>
    makePeerConfig({ deviceId: "peer", name: "Peer", hubUrl, rootDir: "/work", ...ex });
  const node = (nodeId: string, urls: string[], ex: Partial<ClusterHubEndpoint> = {}): ClusterHubEndpoint =>
    ({ nodeId, name: nodeId, role: "primary", priority: 0, online: true, urls, ...ex });
  const topo = (...hubs: ClusterHubEndpoint[]): NonNullable<DevicePeerConfig["cluster"]> => ({
    version: 1, hubId: "group", primaryNodeId: hubs[0]!.nodeId, preferredPrimaryNodeId: hubs[0]!.nodeId, epoch: 1, updatedAt: 0, hubs,
  });
  const mkSel = (config: DevicePeerConfig, activeHub: string, opts?: Parameters<typeof createPeerEndpointSelector>[1], activeNodeId?: string) =>
    createPeerEndpointSelector({ config, activeHub: new URL(activeHub), ...(activeNodeId ? { activeNodeId } : {}) }, opts);
  const cool = (c: Cd, ...os: string[]) => os.map((o) => c.isCoolingDown(o));
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const untilAborted = (s: AbortSignal) => new Promise<never>((_, r) => s.addEventListener("abort", () => r(s.reason), { once: true }));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    pinnedFetch.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("paces tiers at 150ms, skips empty tiers, cancels slow siblings, and manages cooldown", async () => {
    const starts: Array<[string, number]> = [];
    const cd = new Cd(Date.now);
    const lan2 = { ...lan, origin: "http://10.12.34.56" };
    const r1 = sel([tail, relay, direct, lan, lan2], { cooldown: cd, probe: async (t) => {
        starts.push([t.origin, Date.now()]);
        if (t.route === "tailscale") return "ok";
        throw Object.assign(new Error("HTTP"), { status: t.route === "public" ? 403 : 401 });
      },
    });
    await tick(149);
    eq(starts, [[L, 0], [lan2.origin, 0]]);
    await tick(301);
    eq(starts, [[L, 0], [lan2.origin, 0], [D, 150], [R, 300], [T, 450]]);
    match(await r1, { target: tail, value: "ok" });
    eq([...cool(cd, D, R), vi.getTimerCount()], [true, true, 0]);

    const cd2 = new Cd();
    const sigs = new Map<string, AbortSignal>();
    const r2 = sel([tail, lan], { cooldown: cd2, probe: async (t, s) => {
        sigs.set(t.origin, s);
        if (t.origin === L) await untilAborted(s);
      },
    });
    await tick(149);
    eq([...sigs.keys()], [L]);
    await tick(1);
    eq([(await r2).target.origin, sigs.get(L)?.aborted, sigs.get(T)?.aborted, cd2.isCoolingDown(L)], [T, true, false, false]);
    eq((await sel([tail, lan], { cooldown: cd2, probe: async () => "n" })).target.origin, L);

    let now = 1_000;
    const cd3 = new Cd(() => now);
    cd3.recordFailure(L);
    cd3.recordFailure(R);
    const wave: string[] = [];
    const probeOnly = (okRoute: string) => async (x: PeerRouteTarget) => {
      wave.push(x.origin);
      if (x.route !== okRoute) throw new Error("down");
    };
    const r3 = sel([lan, relay, tail], { cooldown: cd3, probe: probeOnly("relay") });
    await tick(149);
    eq(wave, [T]);
    await tick(1);
    eq([(await r3).target.origin, wave, cd3.isCoolingDown(R)], [R, [T, L, R], false]);
    cd3.recordFailure(R);
    wave.length = 0;
    const r4 = sel([tail, relay, lan], { cooldown: cd3, probe: probeOnly("tailscale") });
    eq([wave, (await r4).target.origin], [[L, R, T], T]);
    now += 29_999;
    expect(cd3.isCoolingDown(L)).toBe(true);
    now += 1;
    expect(cd3.isCoolingDown(L)).toBe(false);

    const cd4 = new Cd();
    await expect(sel([direct], { cooldown: cd4, probe: rejectErr("down") })).rejects.toThrow("down");
    const obs: string[] = [];
    const altDirect = { ...direct, nodeId: "n2", spkiSHA256: "b".repeat(64) };
    const r5 = await sel([altDirect, tail], { cooldown: cd4, probe: async (x) => void obs.push(x.origin) });
    eq([r5.target.origin, obs], [T, [T]]);

    const late = createDeferred<void>();
    let branch!: AbortSignal;
    const stale = sel([lan, direct], { cooldown: cd4, probe: (_x, s) => {
        branch = s;
        return late.promise;
      },
    });
    const staleDone = expect(stale).rejects.toMatchObject({ name: "AbortError" });
    cd4.bumpNetworkGeneration();
    eq([branch.aborted, cd4.networkGeneration], [true, 1]);
    await staleDone;
    late.reject(new Error("old"));
    await tick(1_000);
    eq(cool(cd4, L, D), [false, false]);

    const tout = expect(sel([lan], { cooldown: cd4, timeoutMs: 40, probe: () => new Promise(() => {}) })).rejects.toMatchObject({ name: "TimeoutError" });
    await tick(40);
    await tout;
    expect(cd4.isCoolingDown(L)).toBe(true);

    const stop = new AbortController();
    const pFn = vi.fn((_x: PeerRouteTarget, s: AbortSignal) => untilAborted(s));
    const aborted = expect(sel([direct, tail], { cooldown: cd4, probe: pFn, signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
    stop.abort();
    await aborted;
    await tick(200);
    eq([pFn.mock.calls.length, ...cool(cd4, D, T), vi.getTimerCount()], [1, false, false, 0]);
  });

  it("filters unsafe targets and resolves legacy IPs, active relays, mobile fallback, and upgrades", async () => {
    const pubLan = { route: "lan" as const, origin: "http://[::ffff:808:808]" };
    const bad: PeerRouteTarget[] = [{ ...relay, route: "lan", relayNodeId: undefined }, { ...relay, relayNodeId: "self" },
      { ...direct, origin: "http://203.0.113.4", spkiSHA256: pin }, { ...direct, spkiSHA256: undefined },
      { ...relay, origin: "https://other.example", spkiSHA256: "short" }, pubLan,
      { ...pubLan, origin: "https://[2606:4700::1111]" }, { ...lan, origin: "file:///tmp" },
    ];
    const probe = vi.fn(async (t: PeerRouteTarget) => t.origin);
    await expect(sel(bad, { selfDeviceId: "self", probe })).rejects.toThrow("没有可探测");
    expect(probe).not.toHaveBeenCalled();
    eq([(await sel([...bad, tail], { selfDeviceId: "self", probe })).target.origin, probe.mock.calls.length], [T, 1]);

    const pubV6 = "https://[2606:4700::1111]";
    const cfg1 = prof(T, { cluster: topo(node("primary", [T, "http://8.8.8.8", pubV6])) });
    const p1 = vi.fn(async () => {});
    const s1 = mkSel(cfg1, T, { probe: p1 });
    eq(s1.currentPrimaryUrls(), [T]);
    match(await s1.selectPrimaryRoute(), { route: "tailscale", nodeId: "primary", origin: T });
    expect(p1).not.toHaveBeenCalled();
    match(s1.primaryTargetForOrigin(pubV6, pin), { nodeId: "primary", spkiSHA256: pin });
    expect(s1.primaryTargetForOrigin("https://unadvertised.example", pin)).toBeUndefined();
    cfg1.hubSpkiSHA256 = pin;
    match(s1.eligibleTarget(pubV6), { route: "public", spkiSHA256: pin });
    expect(s1.eligibleTarget("http://8.8.8.8", "primary", pin)).toBeUndefined();
    match(await s1.selectPrimaryRoute(), { route: "public" });
    expect(p1).toHaveBeenCalledOnce();

    const nextPin = "c".repeat(64);
    const p2 = vi.fn(async () => {});
    const cfg2 = prof(R, { hubEndpoints: [relay, lan], hubSpkiSHA256: pin, cluster: topo(
        node("old", [R, L], { spkiSHA256: pin, endpoints: [relay, lan] }),
        node("next", [R, T], { role: "standby", spkiSHA256: nextPin, endpoints: [relay, tail] }),),
    });
    const s2 = mkSel(cfg2, R, { probe: p2 }, "next");
    eq(s2.currentPrimaryUrls(), [R, T]);
    match(s2.eligibleTarget(R), { nodeId: "next", spkiSHA256: nextPin });
    eq([(await s2.selectPrimaryRoute()).spkiSHA256, await s2.probeBetterRoute(), p2.mock.calls.length], [nextPin, undefined, 1]);

    const selfR = { ...relay, relayNodeId: "peer" };
    const mobNode = node("primary", [R], { mobile: { spkiSHA256: pin, candidates: [selfR, direct] } });
    const s3 = mkSel(prof(R, { cluster: topo(mobNode) }), R);
    eq([s3.currentPrimaryUrls(), s3.relayControlTarget()], [[D], { origin: D, spkiSHA256: pin }]);
    match(await s3.selectPrimaryRoute(), { origin: D, spkiSHA256: pin, nodeId: "primary" });

    let fail = true;
    const tried: string[] = [];
    const s4 = mkSel(prof(R, { hubSpkiSHA256: pin, hubEndpoints: [lan, direct, relay, tail] }), R, { now: Date.now,
      probe: async (x) => {
        tried.push(x.origin);
        if (fail) throw new Error("no");
      },
    });
    const f1 = s4.probeBetterRoute();
    await tick(150);
    eq([await f1, tried], [undefined, [L, D]]);
    fail = false;
    expect(await s4.probeBetterRoute()).toBeUndefined();
    s4.networkChanged();
    eq([(await s4.probeBetterRoute())?.origin, tried], [L, [L, D, L]]);
  });

  it("uses pinned vs plain transport per route, isolates SPKI mismatch, and checks legacy Hub", async () => {
    const cases = [
      ["lan", L, pin, false], ["lan", "https://192.168.1.12", undefined, false],
      ["lan", "https://192.168.1.12", pin, true], ["tailscale", T, pin, false],
      ["tailscale", "https://desktop.home.ts.net", undefined, false],
      ["tailscale", "https://desktop.home.ts.net", pin, true],
      ["public", D, pin, true], ["relay", R, pin, true],] as const;
    const okStatus = () => Response.json({ version: 1, nodeId: "primary", hubId: "group", active: true, epoch: 1 });
    for (const [route, origin, fp, pinned] of cases) {
      const plain = vi.fn(async () => okStatus());
      vi.stubGlobal("fetch", plain);
      pinnedFetch.mockReset().mockImplementation(async () => okStatus());
      const tgt = { route, origin, ...(route === "relay" ? { relayNodeId: "gw" } : {}) };
      const cfg = prof(origin, { hubSpkiSHA256: fp, cluster: topo(node("primary", [origin], { endpoints: [tgt] })) });
      expect(await mkSel(cfg, origin).isPrimaryCurrentlyReachable()).toBe(true);
      const url = new URL("/api/cluster/node/status", origin);
      const init = oc({ redirect: "error", signal: expect.any(AbortSignal) });
      if (pinned) {
        expect(pinnedFetch).toHaveBeenCalledExactlyOnceWith(url, init, { expectedSpkiSHA256: fp, nodeId: "primary", signal: expect.any(AbortSignal) });
        expect(plain).not.toHaveBeenCalled();
      } else {
        expect(plain).toHaveBeenCalledExactlyOnceWith(url, init);
        expect(pinnedFetch).not.toHaveBeenCalled();
      }
    }

    const cd = new Cd();
    const mismatch = Object.assign(new Error("SPKI mismatch"), { code: "kulo_spki_mismatch" });
    await expect(sel([direct], { cooldown: cd, probe: rejectErr(mismatch) })).rejects.toBe(mismatch);
    expect(cd.isCoolingDown(D)).toBe(false);
    const plain2 = vi.fn();
    vi.stubGlobal("fetch", plain2);
    pinnedFetch.mockReset().mockRejectedValue(mismatch);
    expect(await mkSel(prof(D, { hubSpkiSHA256: pin, hubEndpoints: [direct] }), D).isPrimaryCurrentlyReachable()).toBe(false);
    eq([pinnedFetch.mock.calls.length, plain2.mock.calls.length], [1, 0]);

    let id = "group";
    const paths: string[] = [];
    const cfgL = prof(R, { hubId: "group", hubEndpoints: [relay, lan], hubSpkiSHA256: pin });
    vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
      paths.push(url.pathname);
      const h = new Headers(init.headers);
      if (url.pathname === "/api/cluster/node/status") return new Response(null, { status: 404 });
      if (url.pathname === "/_kulo/cluster/status") {
        expect(h.has("authorization")).toBe(false);
        return new Response(null, { status: 401 });
      }
      eq(h.get("authorization"), `Bearer ${cfgL.clientToken}`);
      return Response.json({ role: "joined", currentDeviceId: cfgL.deviceId, hubId: id });
    }));
    const sLeg = mkSel(cfgL, R);
    eq([(await sLeg.probeBetterRoute())?.origin, paths], [L, ["/api/cluster/node/status", "/_kulo/cluster/status", "/api/devices"]]);
    id = "other";
    expect(await sLeg.probeBetterRoute()).toBeUndefined();

    const emptyDev = vi.fn(async (u: URL) => (u.pathname === "/api/devices" ? Response.json({}) : new Response(null, { status: 404 })));
    vi.stubGlobal("fetch", emptyDev);
    eq([await mkSel(prof(L), L).isPrimaryCurrentlyReachable(), emptyDev.mock.calls.length], [true, 3]);
  });
});

describe("Grok Bot explicit local CDP boundary & nonce observation", () => {
  type Entry = { id: string, kind: string, role?: string, content?: string, clientNonce?: string, message?: { type: string, content: string } };
  type Row = { id: string, isRunning?: boolean, runningSessionIds?: string[] };
  type Send = { agentId: string, prompt: string, attachments: unknown[], onNonceAssigned: (v: { nonce: string }) => void };
  type DesktopOpts = { socketUrl?: (p: number) => string, redirect?: boolean, dropSendReply?: boolean,
    busy?: boolean, onSend?: (r: Send, e: Entry[], row: Row) => void | Promise<void>,
  };

  async function desktop(opts: DesktopOpts = {}) {
    const id = "exact-bot";
    const selected: Entry[] = [{ id: "ou0", kind: "message", role: "user", content: "old" },
      { id: "oa0", kind: "message", role: "assistant", content: "private" },];
    const row: Row = { id, isRunning: opts.busy ?? false, runningSessionIds: [] };
    const rows = new Map([[id, row], ["other-bot", { id: "other-bot" }]]);
    const reads: string[] = [];
    const sends: Send[] = [];
    const interrupts: unknown[] = [];
    const methods: string[] = [];
    const stats = { rosterReads: 0, releases: 0, connections: 0 };
    const stores = { roster: { createAgent: throwErr("no create"), interruptAgentRun: (v: unknown) => interrupts.push(v),
        snapshots: { get: () => ({ agentsById: (stats.rosterReads += 1, rows) }) }, }, transcript: {
        snapshotsFor: (bot: string) => {
          reads.push(bot);
          if (bot !== id) throw new Error("unrelated");
          return { get: () => ({ loadState: "ready", entries: selected }) };
        }, observeEntries: (bot: string) => {
          if (bot !== id) throw new Error("unrelated");
          return () => stats.releases++;
        }, load: throwErr("no load"), loadOlder: throwErr("no loadOlder"), }, sendJournal: {
        sendPrompt: async (req: Send) => {
          sends.push(req);
          if (req.agentId !== id) throw new Error("wrong Bot");
          if (opts.onSend) return opts.onSend(req, selected, row);
          req.onNonceAssigned({ nonce: "owned-nonce" });
          selected.push({ id: "ou", kind: "message", role: "user", content: req.prompt, clientNonce: "owned-nonce" },
            { id: "or", kind: "send-message", message: { type: "text", content: "owned" } },);
        }, },
    };
    const page = vm.createContext({ setTimeout, clearTimeout, console });
    page.window = page;
    page.document = { body: { __reactFiber$test: { memoizedProps: { value: stores }, return: null } }, querySelectorAll: () => [] };
    const srv = await createMockHttpServer(() => (opts.redirect
      ? { status: 302, headers: { Location: "http://192.0.2.1:9333/json/list" } }
      : [{ type: "page", title: "Grok Bot",
          url: "file:///Applications/Grok%20Bot.app/Contents/Resources/app.asar/renderer/index.html",
          webSocketDebuggerUrl: opts.socketUrl?.(srv.port) ?? `ws://127.0.0.1:${srv.port}/devtools/page/main`,
        }]));
    const wss = new WebSocketServer({ server: srv.server });
    wss.on("connection", (ws) => {
      stats.connections += 1;
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString()) as { id: number, method: string, params?: { expression?: string } };
        methods.push(msg.method);
        let result: unknown;
        if (msg.method === "Runtime.getIsolateId") result = { id: "fake-iso" };
        else if (msg.method === "Runtime.evaluate") {
          const before = sends.length;
          try {
            const value = await vm.runInContext(msg.params?.expression ?? "", page, { timeout: 1000 });
            if (opts.dropSendReply && sends.length > before) return ws.terminate();
            result = { result: { type: "object", value } };
          } catch {
            result = { exceptionDetails: { text: "fake-err" } };
          } } else return ws.send(JSON.stringify({ id: msg.id, error: { message: "unsupported" } }));
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, result }));
      });
    });
    registerCleanup(() => {
      for (const c of wss.clients) c.terminate();
      return new Promise<void>((r) => wss.close(() => r()));
    });
    const binding: ExternalAgentBinding = { kind: "grok-bot", envId: "local-test", agentRef: id, cdpUrl: srv.origin, experimental: true };
    return { binding, reads, sends, interrupts, methods, stats, requests: () => srv.requests.map((r) => r.url) };
  }

  function makeCtx(binding: ExternalAgentBinding, over: Partial<ExternalDriverContext> = {}) {
    const done = createDeferred<{ state: string, error?: string }>();
    const ctx: ExternalDriverContext = {
      binding, executable: "", cwd: "/work", readOnly: false, prompt: "p", timeoutMs: 6000, servers: [],
      pipe: vi.fn(rejectErr("no pipe")), event: vi.fn(), session: vi.fn(), submitted: vi.fn(),
      complete: vi.fn((state, error) => done.resolve({ state, error })), permission: vi.fn(rejectErr("no perm")), ...over, };
    return { ctx, completion: done.promise };
  }

  const msgEvents = (ctx: ExternalDriverContext) => vi.mocked(ctx.event).mock.calls.filter(([t]) => t === "message");
  async function openDriver(ctx: ExternalDriverContext): Promise<ExternalDriver> {
    const d = await connectGrok(ctx);
    registerCleanup(() => d.close());
    return d;
  }

  it("enforces local CDP origin, handshake, WS origin, redirect, opt-in, and option guards", async () => {
    const badUrls = [
      "https://127.0.0.1:9333", "localhost:9333", "127.1:9333", "2130706433:9333",
      "0x7f000001:9333", "192.0.2.1:9333", "user:canary@127.0.0.1:9333", "127.0.0.1:9333/?token=canary",
      "127.0.0.1:9333/json/list", "127.0.0.1:9333/#debug", "[::ffff:127.0.0.1]:9333", "[::1]:0",].map(toHttp);
    for (const cdpUrl of badUrls) {
      const r = await detectGrok({ kind: "grok-bot", envId: "t", agentRef: "bot", experimental: true, cdpUrl });
      expect(r.installed, cdpUrl).toBe(false);
      expect(r.error).not.toContain("canary");
    }

    const f = await desktop();
    match(await detectGrok(f.binding), { installed: true, authenticated: null, models: [],
      capabilities: { resume: false, cancel: false, permissions: false, collaboration: false, terminalEvidence: "observed" },
    });
    eq([f.requests(), f.methods, f.stats.rosterReads, f.reads, f.sends], [["/json/list"], ["Runtime.getIsolateId"], 0, [], []]);

    for (const opts of [
      { socketUrl: () => "ws://192.0.2.1:9333/devtools/page/w" },
      { socketUrl: (p: number) => `ws://127.0.0.1:${p + 1}/devtools/page/w` },
      { redirect: true },]) {
      const bad = await desktop(opts);
      eq([(await detectGrok(bad.binding)).installed, bad.stats.connections], [false, 0]);
    }

    const clean = await desktop();
    eq([(await detectGrok({ ...clean.binding, experimental: false })).installed, (await detectGrok({ ...clean.binding, agentRef: "" })).installed], [false, false]);
    for (const [over, err] of [[{ modelId: "grok" }, "model selection"], [{ thinkingLevel: "high" }, "thinking level"], [{ sessionId: "s" }, "resume"]] as const) {
      await expect(openDriver(makeCtx(clean.binding, over).ctx)).rejects.toThrow(err);
    }
    eq(clean.requests(), []);
    await expect(openDriver(makeCtx({ ...clean.binding, agentRef: "Wrong" }).ctx)).rejects.toThrow("exact idle Bot");
    eq(clean.sends, []);
  });

  it("isolates nonce-scoped replies, guards busy/ambiguous turns, and refuses unowned cancel", async () => {
    const f = await desktop();
    const c1 = makeCtx(f.binding);
    await openDriver(c1.ctx);
    const out = await c1.completion;
    match(out, { state: "uncertain" });
    expect(out.error).toContain("main Agent acceptance");
    eq(msgEvents(c1.ctx), [["message", "owned"]]);
    eq(f.sends, [oc({ agentId: f.binding.agentRef, attachments: [], prompt: c1.ctx.prompt })]);
    const calls = [c1.ctx.submitted, c1.ctx.session, c1.ctx.pipe, c1.ctx.permission].map((fn) => vi.mocked(fn).mock.calls.length);
    eq([f.reads.every((x) => x === f.binding.agentRef), ...calls], [true, 1, 0, 0, 0]);
    await vi.waitFor(() => eq(f.stats.releases, 1));

    const busy = await desktop({ busy: true });
    const cBusy = makeCtx(busy.binding);
    await expect(openDriver(cBusy.ctx)).rejects.toThrow("exact idle Bot");
    eq([busy.sends, vi.mocked(cBusy.ctx.submitted).mock.calls.length], [[], 0]);

    const uMsg = (id: string, content: string, clientNonce?: string): Entry =>
      ({ id, kind: "message", role: "user", content, ...(clientNonce ? { clientNonce } : {}) });
    const aMsg: Entry = { id: "a1", kind: "message", role: "assistant", content: "no" };
    const uncertainCases: DesktopOpts[] = [{ onSend: (r, e) => void e.push(uMsg("u", r.prompt, "other"), aMsg) },
      ...(["wrong-prompt", "duplicate-nonce", "new-user"] as const).map((v): DesktopOpts => ({ onSend: (r, e) => {
          r.onNonceAssigned({ nonce: "owned-nonce" });
          e.push(uMsg("u1", v === "wrong-prompt" ? "other" : r.prompt, "owned-nonce"));
          if (v === "duplicate-nonce") e.push(uMsg("u2", r.prompt, "owned-nonce"));
          if (v === "new-user") e.push(uMsg("u3", "another"));
          e.push(aMsg);
        }, })), { dropSendReply: true },];
    for (const opts of uncertainCases) {
      const fx = await desktop(opts);
      const cx = makeCtx(fx.binding);
      await openDriver(cx.ctx);
      eq([(await cx.completion).state, fx.sends.length, msgEvents(cx.ctx)], ["uncertain", 1, []]);
    }

    const run = await desktop({ onSend: (r, e, row) => {
        r.onNonceAssigned({ nonce: "owned-nonce" });
        e.push(uMsg("u", r.prompt, "owned-nonce"));
        row.isRunning = true;
        row.runningSessionIds = ["unproven"];
      },
    });
    const cRun = makeCtx(run.binding);
    const drv = await openDriver(cRun.ctx);
    await expect(drv.cancel()).rejects.toThrow("Kulo-owned native session");
    eq(run.interrupts, []);
    expect(cRun.ctx.complete).not.toHaveBeenCalledWith("cancelled", expect.anything());
    drv.close();
    await vi.waitFor(() => eq(run.stats.releases, 1));
    eq(run.interrupts, []);
  });
});
