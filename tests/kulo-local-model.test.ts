import vm from "node:vm";
import { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  isAllowedPrivateModelIp, isPrivateLocalModelEndpoint, supportsKeylessLocalModel,
  unwrapIpv4MappedIpv6, type ClusterHubEndpoint, type DevicePeerConfig, type ExternalAgentBinding,
} from "@kulo/protocol";
import { KuloProviderManager, KuloSettingsDoc, resolveHubConfig } from "@kulo/hub";
import { modelFetch, retainEnvironmentProxy } from "../packages/hub/src/http-transport.js";
import {
  assertResolvedLocalModelEndpoint, LOCAL_KEYLESS_SYNTHETIC_API_KEY,
} from "../packages/hub/src/local-model-endpoint.js";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import { applySettingsBlockUpdate, hydrateSettingsFromConfig } from "../packages/hub/src/settings.js";
import { isLoopbackBaseUrl } from "../packages/hub/src/usage-caps.js";
import {
  createPeerEndpointSelector, EndpointCooldownTracker, selectBestEndpoint, type PeerRouteTarget,
} from "../packages/env/src/endpoint-selector.js";
import type { ExternalDriver, ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { connectGrok, detectGrok } from "../packages/env/src/external-agent-grok.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import {
  allToolResults, collectContextTools, createHubFixture, textTurn, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const { pinnedFetch } = vi.hoisted(() => ({ pinnedFetch: vi.fn() }));
vi.mock("../packages/env/src/pinned-tls.js", () => ({ pinnedFetch }));

const throwErr = (msg: string | Error) => () => {
  throw typeof msg === "string" ? new Error(msg) : msg;
};
const rejectErr = (msg: string | Error) => async () => {
  throw typeof msg === "string" ? new Error(msg) : msg;
};
const toHttp = (s: string) => (s.includes("://") ? s : `http://${s}`);

function memCreds() {
  const saved = new Map<string, unknown>();
  const store = {
    read: async (id: string) => saved.get(id),
    write: async (id: string, c: unknown) => saved.set(id, c),
    modify: async (id: string, fn: (c: unknown) => Promise<unknown>) => {
      const next = await fn(saved.get(id));
      if (next) saved.set(id, next);
      else saved.delete(id);
    },
    delete: async (id: string) => saved.delete(id),
    list: async () => [...saved.keys()],
  };
  return { saved, store: store as never };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Local keyless model allowlist, DNS defense, proxy bypass, and registration", () => {
  it("enforces IPv4-mapped normalization, allowlist/blocklist, and DNS rebinding defense", async () => {
    expect(unwrapIpv4MappedIpv6("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(unwrapIpv4MappedIpv6("[::ffff:7f00:1]")).toBe("127.0.0.1");
    expect(unwrapIpv4MappedIpv6("[::ffff:c0a8:132]")).toBe("192.168.1.50");
    const allowed = [
      "127.0.0.1:11434/v1", "[::1]:8000/v1", "[::ffff:127.0.0.1]:8000/v1",
      "192.168.1.50:8000/v1", "192.168.1.5:8080/v1", "172.16.0.9:8000/v1",
      "100.64.0.10:8000/v1", "[fd00::1]:8000/v1", "localhost:11434/v1",
      "sub.localhost:11434/v1", "localstation.local:8000/v1",
      "localstation.lan:8000/v1", "localstation:8000/v1",
    ].map(toHttp);
    for (const u of allowed) {
      expect(isPrivateLocalModelEndpoint(u), u).toBe(true);
      expect(supportsKeylessLocalModel(u, "openai-completions"), u).toBe(true);
      expect(supportsKeylessLocalModel(u, "openai-responses"), u).toBe(true);
      expect(supportsKeylessLocalModel(u, "anthropic-messages"), u).toBe(false);
    }
    const blocked = [
      "https://api.openai.com/v1", "8.8.8.8:8000/v1",
      "metadata.google.internal/computeMetadata/v1", "instance-data.ec2.internal/latest/meta-data",
      "kubernetes.default.svc.cluster.local/api", "metadata/v1", "wpad/wpad.dat", "kubernetes/api",
      "169.254.169.254/latest/meta-data", "100.100.100.200/latest/meta-data",
      "0.0.0.0:8000/v1", "[::]:8000/v1", "[fe80::1]:8000/v1", "224.0.0.1:8000/v1",
      "255.255.255.255:8000/v1", "user:pass@192.168.1.50:8000/v1",
      "192.168.1.50:8000/v1?foo=bar", "ftp://192.168.1.50:8000/v1",
    ].map(toHttp);
    for (const u of blocked) {
      expect(isPrivateLocalModelEndpoint(u), u).toBe(false);
      expect(supportsKeylessLocalModel(u, "openai-completions"), u).toBe(false);
    }
    expect(isAllowedPrivateModelIp("100.100.100.200")).toBe(false);
    expect(isAllowedPrivateModelIp("100.64.0.10")).toBe(true);
    expect(isLoopbackBaseUrl("http://192.168.1.50:8000/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://100.64.0.10:8000/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://169.254.169.254/v1")).toBe(false);
    expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);

    const dns = (addrs: string[]) => async () => addrs.map((address) => ({ address }));
    const lanUrl = "http://localstation.local:8000/v1";
    await expect(assertResolvedLocalModelEndpoint(lanUrl, dns(["192.168.1.50"]))).resolves.toBeUndefined();
    await expect(assertResolvedLocalModelEndpoint(lanUrl, dns(["169.254.169.254"]))).rejects.toThrow(/非私有局域网|受保护/);
    await expect(assertResolvedLocalModelEndpoint(lanUrl, dns(["192.168.1.50", "1.1.1.1"]))).rejects.toThrow(/非私有局域网|受保护/);
    await expect(assertResolvedLocalModelEndpoint("https://api.openai.com/v1")).rejects.toThrow(/私有局域网/);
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
    expect(await res.json()).toEqual({ ok: true });
    const disc = await fetchLiveProviderModels({
      api: "openai-completions", baseUrl: `${local.origin}/v1`, signal: AbortSignal.timeout(5_000),
    });
    expect(disc.map((m) => m.id)).toEqual(["inkling-4bit"]);
    expect(proxyHits).toBe(0);

    const stateDir = useTempDir("kulo-keyless-");
    const { saved, store } = memCreds();
    const mgr = new KuloProviderManager({ stateDir, credentials: store });
    const lanProv = {
      id: "api-lan", name: "LAN", api: "openai-completions" as const,
      baseUrl: "http://192.168.1.50:8000/v1", authMode: "none" as const, models: [{ id: "inkling-4bit" }],
    };
    mgr.syncProviders({ ...resolveHubConfig().model, customProviders: [lanProv] }, {});
    expect((await mgr.listCatalog()).find((p) => p.id === "api-lan")?.authenticated).toBe(true);
    expect(saved.size).toBe(0);
    const resolveKey = mgr.models.getProvider("api-lan")!.auth.apiKey!.resolve;
    const sig = new AbortController().signal;
    expect((await resolveKey({ ctx: {} as never, credential: undefined, signal: sig }))?.auth.apiKey)
      .toBe(LOCAL_KEYLESS_SYNTHETIC_API_KEY);
    const real = { type: "api_key" as const, key: "sk-real", env: { KULO_API_KEY_ORIGIN: "http://192.168.1.50:8000" } };
    expect((await resolveKey({ ctx: {} as never, credential: real, signal: sig }))?.auth.apiKey).toBe("sk-real");

    const doc = KuloSettingsDoc.definition.initial();
    hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir }));
    expect(() => applySettingsBlockUpdate(doc, "model", doc.revisions.model, {
      ...doc.model, customProviders: [{ ...lanProv, id: "api-pub", baseUrl: "https://api.openai.com/v1" }],
    })).toThrow(/免密模式/);
  });

  it("registers a local OpenAI server via Main Chat, syncs revisions, and saves keyless card", async () => {
    const local = await createMockHttpServer({
      "/v1/models": { data: [{ id: "inkling-4bit" }, { id: "text-embedding-3-small" }, { id: "whisper-large-v3" }] },
      "/v1/chat/completions": {
        id: "c1", object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      },
    });
    let offered = false;
    let results: Array<{ name: string, isError: boolean, text: string }> = [];
    const fx = await createHubFixture({
      prefix: "kulo-lreg-", provider: "local-reg", modelId: "main-m", enableLocalEnv: true,
      scripted: { provider: "local-reg", models: [{ id: "main-m", reasoning: true }] },
      orchestrator: [
        toolTurn("tool_search", { query: "读取一下现在的模型和设备设置", limit: 3 }),
        toolTurn("kulo_settings_read", {}),
        (ctx) => {
          offered = collectContextTools(ctx).has("kulo_local_model_register");
          return toolTurn("kulo_local_model_register", {
            name: "LocalStation", base_url: `${local.origin}/v1`, verify_model_id: "inkling-4bit",
          });
        },
        toolTurn("kulo_settings_update", {
          block: "model", changes: JSON.stringify({ thinkingLevel: "medium" }), title: "调整思考强度",
        }),
        (ctx) => {
          results = allToolResults(ctx).map((m) => ({
            name: m.toolName, isError: Boolean(m.isError), text: toolResultText(m),
          }));
          return textTurn("已注册 LocalStation 并调整思考强度。");
        },
      ],
    });
    const pm = new KuloProviderManager({ stateDir: fx.stateDir, credentials: memCreds().store });
    vi.spyOn(fx.hub, "discoverProviderModels").mockImplementation((r) => pm.discoverModels(r));
    vi.spyOn(fx.hub, "resolveModelMetadata").mockImplementation((r) => pm.resolveModelMetadata(r));

    await (await fx.hub.sendUserMessage("帮我把本地 LocalStation 模型接进来")).wait(BACKGROUND_CONTEXT);
    expect(offered).toBe(true);
    const reg = results.find((r) => r.name === "kulo_local_model_register");
    expect(reg?.isError).toBe(false);
    const parsed = JSON.parse(reg!.text);
    expect(parsed).toMatchObject({
      name: "LocalStation", authMode: "none", modelIds: ["inkling-4bit"], discoveredCount: 1,
      verification: { modelId: "inkling-4bit", ok: true },
    });
    expect(results.find((r) => r.name === "kulo_settings_update")?.isError).toBe(false);
    expect(fx.hub.connectionManager.redact(LOCAL_KEYLESS_SYNTHETIC_API_KEY)).toBe(LOCAL_KEYLESS_SYNTHETIC_API_KEY);

    const mc = fx.hub.modelConfiguration;
    const baseUrl = `${local.origin}/v1`;
    const idem = await mc.registerLocalProvider({ name: "Renamed", baseUrl, commandId: "c-idem" });
    expect(idem.providerId).toBe(parsed.providerId);
    expect(fx.hub.getSettingsView().blocks.model.value.customProviders).toHaveLength(1);

    fx.hub.settingsAssistant.updateContext({
      clientId: "w1", module: "models", active: true, hasUnsavedChanges: true, appearance: "dark",
    });
    await expect(fx.hub.settingsAssistant.registerLocalModel({ name: "B", baseUrl, commandId: "c-u" }))
      .rejects.toThrow(/尚未保存/);
    await expect(mc.registerLocalProvider({ name: "P", baseUrl: "https://api.openai.com/v1", commandId: "c-p" }))
      .rejects.toThrow(/私有局域网/);

    const mb = fx.hub.getSettingsView().blocks.model;
    const cloud = {
      id: "api-cloud", name: "DeepSeek", preset: "deepseek", api: "openai-completions" as const,
      baseUrl: "https://api.deepseek.com/v1", models: [{ id: "deepseek-chat" }],
    };
    await fx.hub.updateSettingsBlock("model", mb.revision, {
      ...mb.value, customProviders: [...(mb.value.customProviders ?? []), cloud],
    });
    await expect(mc.registerLocalProvider({ providerId: "api-cloud", name: "H", baseUrl, commandId: "c-h" }))
      .rejects.toMatchObject({ code: "model_provider_not_local" });

    let d = await mc.prepare({ clientId: "card", name: "CardLocal", api: "openai-completions", baseUrl });
    d = await mc.discover("card", d.revision, d.id);
    d = await mc.updateDraft({
      clientId: "card", draftId: d.id, expectedRevision: d.revision,
      provider: d.provider, selectedModelIds: ["inkling-4bit"],
    });
    const tested = await mc.test({
      clientId: "card", draftId: d.id, expectedRevision: d.revision, modelId: "inkling-4bit", commandId: "ct1",
    });
    expect(tested.verification.ok).toBe(true);
    const saved = await mc.save({
      clientId: "card", draftId: tested.draft.id, expectedRevision: tested.draft.revision, commandId: "cs1",
    });
    expect(saved.settings.blocks.model.value.customProviders?.find((p) => p.id === saved.providerId)?.authMode)
      .toBe("none");
  });
});

describe("Peer endpoint selector & cooldown", () => {
  const pin = "a".repeat(64);
  const lan: PeerRouteTarget = { route: "lan", origin: "http://192.168.1.12:7788" };
  const direct: PeerRouteTarget = { route: "public", origin: "https://203.0.113.4:7790", spkiSHA256: pin };
  const relay: PeerRouteTarget = {
    route: "relay", origin: "https://relay.example:7790", relayNodeId: "gw", spkiSHA256: pin,
  };
  const tail: PeerRouteTarget = { route: "tailscale", origin: "http://100.90.80.70:7788" };
  const prof = (hubUrl: string, ex: Partial<DevicePeerConfig> = {}) =>
    makePeerConfig({ deviceId: "peer", name: "Peer", hubUrl, rootDir: "/work", ...ex });
  const node = (nodeId: string, urls: string[], ex: Partial<ClusterHubEndpoint> = {}): ClusterHubEndpoint =>
    ({ nodeId, name: nodeId, role: "primary", priority: 0, online: true, urls, ...ex });
  const topo = (...hubs: ClusterHubEndpoint[]): NonNullable<DevicePeerConfig["cluster"]> => ({
    version: 1, hubId: "group", primaryNodeId: hubs[0]!.nodeId,
    preferredPrimaryNodeId: hubs[0]!.nodeId, epoch: 1, updatedAt: 0, hubs,
  });
  const mkSel = (
    config: DevicePeerConfig, activeHub: string,
    opts?: Parameters<typeof createPeerEndpointSelector>[1], activeNodeId?: string,
  ) => createPeerEndpointSelector(
    { config, activeHub: new URL(activeHub), ...(activeNodeId ? { activeNodeId } : {}) }, opts,
  );
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const untilAborted = (s: AbortSignal) =>
    new Promise<never>((_, r) => s.addEventListener("abort", () => r(s.reason), { once: true }));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    pinnedFetch.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("paces tiers at 150ms, skips empty tiers, cancels slow siblings, and manages cooldown", async () => {
    const starts: Array<[string, number]> = [];
    const cd = new EndpointCooldownTracker(Date.now);
    const lan2 = { ...lan, origin: "http://10.12.34.56" };
    const r1 = selectBestEndpoint([tail, relay, direct, lan, lan2], {
      cooldown: cd,
      probe: async (t) => {
        starts.push([t.origin, Date.now()]);
        if (t.route === "tailscale") return "ok";
        throw Object.assign(new Error("HTTP"), { status: t.route === "public" ? 403 : 401 });
      },
    });
    await tick(149);
    expect(starts).toEqual([[lan.origin, 0], [lan2.origin, 0]]);
    await tick(301);
    expect(starts).toEqual([
      [lan.origin, 0], [lan2.origin, 0], [direct.origin, 150], [relay.origin, 300], [tail.origin, 450],
    ]);
    await expect(r1).resolves.toMatchObject({ target: tail, value: "ok" });
    expect(cd.isCoolingDown(direct.origin) && cd.isCoolingDown(relay.origin)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const cd2 = new EndpointCooldownTracker();
    const sigs = new Map<string, AbortSignal>();
    const r2 = selectBestEndpoint([tail, lan], {
      cooldown: cd2,
      probe: async (t, s) => {
        sigs.set(t.origin, s);
        if (t.origin === lan.origin) await untilAborted(s);
      },
    });
    await tick(149);
    expect([...sigs.keys()]).toEqual([lan.origin]);
    await tick(1);
    expect((await r2).target.origin).toBe(tail.origin);
    expect(sigs.get(lan.origin)?.aborted).toBe(true);
    expect(sigs.get(tail.origin)?.aborted).toBe(false);
    expect(cd2.isCoolingDown(lan.origin)).toBe(false);
    expect((await selectBestEndpoint([tail, lan], { cooldown: cd2, probe: async () => "n" })).target.origin)
      .toBe(lan.origin);

    let now = 1_000;
    const cd3 = new EndpointCooldownTracker(() => now);
    cd3.recordFailure(lan.origin);
    cd3.recordFailure(relay.origin);
    const wave: string[] = [];
    const r3 = selectBestEndpoint([lan, relay, tail], {
      cooldown: cd3,
      probe: async (x) => {
        wave.push(x.origin);
        if (x.route !== "relay") throw new Error("down");
      },
    });
    await tick(149);
    expect(wave).toEqual([tail.origin]);
    await tick(1);
    expect((await r3).target.origin).toBe(relay.origin);
    expect(wave).toEqual([tail.origin, lan.origin, relay.origin]);
    expect(cd3.isCoolingDown(relay.origin)).toBe(false);
    cd3.recordFailure(relay.origin);
    wave.length = 0;
    const r4 = selectBestEndpoint([tail, relay, lan], {
      cooldown: cd3,
      probe: async (x) => {
        wave.push(x.origin);
        if (x.route !== "tailscale") throw new Error("down");
      },
    });
    expect(wave).toEqual([lan.origin, relay.origin, tail.origin]);
    expect((await r4).target.origin).toBe(tail.origin);
    now += 29_999;
    expect(cd3.isCoolingDown(lan.origin)).toBe(true);
    now += 1;
    expect(cd3.isCoolingDown(lan.origin)).toBe(false);

    const cd4 = new EndpointCooldownTracker();
    await expect(selectBestEndpoint([direct], { cooldown: cd4, probe: rejectErr("down") })).rejects.toThrow("down");
    const obs: string[] = [];
    const altDirect = { ...direct, nodeId: "n2", spkiSHA256: "b".repeat(64) };
    const r5 = await selectBestEndpoint([altDirect, tail], {
      cooldown: cd4,
      probe: async (x) => {
        obs.push(x.origin);
      },
    });
    expect(r5.target.origin).toBe(tail.origin);
    expect(obs).toEqual([tail.origin]);

    let lateRej!: (e: Error) => void;
    let branch!: AbortSignal;
    const stale = selectBestEndpoint([lan, direct], {
      cooldown: cd4,
      probe: (_x, s) => {
        branch = s;
        return new Promise<void>((_, r) => {
          lateRej = r;
        });
      },
    });
    const staleDone = expect(stale).rejects.toMatchObject({ name: "AbortError" });
    cd4.bumpNetworkGeneration();
    expect(branch.aborted && cd4.networkGeneration === 1).toBe(true);
    await staleDone;
    lateRej(new Error("old"));
    await tick(1_000);
    expect(cd4.isCoolingDown(lan.origin) || cd4.isCoolingDown(direct.origin)).toBe(false);

    const tout = expect(selectBestEndpoint([lan], {
      cooldown: cd4, timeoutMs: 40, probe: () => new Promise(() => {}),
    })).rejects.toMatchObject({ name: "TimeoutError" });
    await tick(40);
    await tout;
    expect(cd4.isCoolingDown(lan.origin)).toBe(true);

    const stop = new AbortController();
    const pFn = vi.fn((_x: PeerRouteTarget, s: AbortSignal) => untilAborted(s));
    const aborted = expect(selectBestEndpoint([direct, tail], {
      cooldown: cd4, probe: pFn, signal: stop.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    stop.abort();
    await aborted;
    await tick(200);
    expect(pFn).toHaveBeenCalledOnce();
    expect(cd4.isCoolingDown(direct.origin) || cd4.isCoolingDown(tail.origin)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("filters unsafe targets and resolves legacy IPs, active relays, mobile fallback, and upgrades", async () => {
    const pubLan = { route: "lan" as const, origin: "http://[::ffff:808:808]" };
    const bad: PeerRouteTarget[] = [
      { ...relay, route: "lan", relayNodeId: undefined }, { ...relay, relayNodeId: "self" },
      { ...direct, origin: "http://203.0.113.4", spkiSHA256: pin }, { ...direct, spkiSHA256: undefined },
      { ...relay, origin: "https://other.example", spkiSHA256: "short" }, pubLan,
      { ...pubLan, origin: "https://[2606:4700::1111]" }, { ...lan, origin: "file:///tmp" },
    ];
    const probe = vi.fn(async (t: PeerRouteTarget) => t.origin);
    await expect(selectBestEndpoint(bad, { selfDeviceId: "self", probe })).rejects.toThrow("没有可探测");
    expect(probe).not.toHaveBeenCalled();
    expect((await selectBestEndpoint([...bad, tail], { selfDeviceId: "self", probe })).target.origin).toBe(tail.origin);
    expect(probe).toHaveBeenCalledOnce();

    const pubV6 = "https://[2606:4700::1111]";
    const cfg1 = prof(tail.origin, { cluster: topo(node("primary", [tail.origin, "http://8.8.8.8", pubV6])) });
    const p1 = vi.fn(async () => {});
    const s1 = mkSel(cfg1, tail.origin, { probe: p1 });
    expect(s1.currentPrimaryUrls()).toEqual([tail.origin]);
    await expect(s1.selectPrimaryRoute()).resolves.toMatchObject({ route: "tailscale", nodeId: "primary", origin: tail.origin });
    expect(p1).not.toHaveBeenCalled();
    expect(s1.primaryTargetForOrigin(pubV6, pin)).toMatchObject({ nodeId: "primary", spkiSHA256: pin });
    expect(s1.primaryTargetForOrigin("https://unadvertised.example", pin)).toBeUndefined();
    cfg1.hubSpkiSHA256 = pin;
    expect(s1.eligibleTarget(pubV6)).toMatchObject({ route: "public", spkiSHA256: pin });
    expect(s1.eligibleTarget("http://8.8.8.8", "primary", pin)).toBeUndefined();
    await expect(s1.selectPrimaryRoute()).resolves.toMatchObject({ route: "public" });
    expect(p1).toHaveBeenCalledOnce();

    const nextPin = "c".repeat(64);
    const p2 = vi.fn(async () => {});
    const cfg2 = prof(relay.origin, {
      hubEndpoints: [relay, lan], hubSpkiSHA256: pin,
      cluster: topo(
        node("old", [relay.origin, lan.origin], { spkiSHA256: pin, endpoints: [relay, lan] }),
        node("next", [relay.origin, tail.origin], { role: "standby", spkiSHA256: nextPin, endpoints: [relay, tail] }),
      ),
    });
    const s2 = mkSel(cfg2, relay.origin, { probe: p2 }, "next");
    expect(s2.currentPrimaryUrls()).toEqual([relay.origin, tail.origin]);
    expect(s2.eligibleTarget(relay.origin)).toMatchObject({ nodeId: "next", spkiSHA256: nextPin });
    expect((await s2.selectPrimaryRoute()).spkiSHA256).toBe(nextPin);
    expect(await s2.probeBetterRoute()).toBeUndefined();
    expect(p2).toHaveBeenCalledOnce();

    const selfR = { ...relay, relayNodeId: "peer" };
    const mobNode = node("primary", [selfR.origin], { mobile: { spkiSHA256: pin, candidates: [selfR, direct] } });
    const s3 = mkSel(prof(selfR.origin, { cluster: topo(mobNode) }), selfR.origin);
    expect(s3.currentPrimaryUrls()).toEqual([direct.origin]);
    expect(await s3.selectPrimaryRoute()).toMatchObject({ origin: direct.origin, spkiSHA256: pin, nodeId: "primary" });
    expect(s3.relayControlTarget()).toEqual({ origin: direct.origin, spkiSHA256: pin });

    let fail = true;
    const tried: string[] = [];
    const cfg4 = prof(relay.origin, { hubSpkiSHA256: pin, hubEndpoints: [lan, direct, relay, tail] });
    const s4 = mkSel(cfg4, relay.origin, {
      now: Date.now,
      probe: async (x) => {
        tried.push(x.origin);
        if (fail) throw new Error("no");
      },
    });
    const f1 = s4.probeBetterRoute();
    await tick(150);
    expect(await f1).toBeUndefined();
    expect(tried).toEqual([lan.origin, direct.origin]);
    fail = false;
    expect(await s4.probeBetterRoute()).toBeUndefined();
    s4.networkChanged();
    expect((await s4.probeBetterRoute())?.origin).toBe(lan.origin);
    expect(tried).toEqual([lan.origin, direct.origin, lan.origin]);
  });

  it("uses pinned vs plain transport per route, isolates SPKI mismatch, and checks legacy Hub", async () => {
    const cases = [
      ["lan", lan.origin, pin, false], ["lan", "https://192.168.1.12", undefined, false],
      ["lan", "https://192.168.1.12", pin, true], ["tailscale", tail.origin, pin, false],
      ["tailscale", "https://desktop.home.ts.net", undefined, false],
      ["tailscale", "https://desktop.home.ts.net", pin, true],
      ["public", direct.origin, pin, true], ["relay", relay.origin, pin, true],
    ] as const;
    const okStatus = () => Response.json({ version: 1, nodeId: "primary", hubId: "group", active: true, epoch: 1 });
    for (const [route, origin, fp, pinned] of cases) {
      const plain = vi.fn(async () => okStatus());
      vi.stubGlobal("fetch", plain);
      pinnedFetch.mockReset().mockImplementation(async () => okStatus());
      const tgt = { route, origin, ...(route === "relay" ? { relayNodeId: "gw" } : {}) };
      const cfg = prof(origin, { hubSpkiSHA256: fp, cluster: topo(node("primary", [origin], { endpoints: [tgt] })) });
      expect(await mkSel(cfg, origin).isPrimaryCurrentlyReachable()).toBe(true);
      const url = new URL("/api/cluster/node/status", origin);
      const init = expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) });
      if (pinned) {
        expect(pinnedFetch).toHaveBeenCalledExactlyOnceWith(
          url, init, { expectedSpkiSHA256: fp, nodeId: "primary", signal: expect.any(AbortSignal) },
        );
        expect(plain).not.toHaveBeenCalled();
      } else {
        expect(plain).toHaveBeenCalledExactlyOnceWith(url, init);
        expect(pinnedFetch).not.toHaveBeenCalled();
      }
    }

    const cd = new EndpointCooldownTracker();
    const mismatch = Object.assign(new Error("SPKI mismatch"), { code: "kulo_spki_mismatch" });
    await expect(selectBestEndpoint([direct], { cooldown: cd, probe: rejectErr(mismatch) })).rejects.toBe(mismatch);
    expect(cd.isCoolingDown(direct.origin)).toBe(false);
    const plain2 = vi.fn();
    vi.stubGlobal("fetch", plain2);
    pinnedFetch.mockReset().mockRejectedValue(mismatch);
    const misCfg = prof(direct.origin, { hubSpkiSHA256: pin, hubEndpoints: [direct] });
    expect(await mkSel(misCfg, direct.origin).isPrimaryCurrentlyReachable()).toBe(false);
    expect(pinnedFetch).toHaveBeenCalledOnce();
    expect(plain2).not.toHaveBeenCalled();

    let id = "group";
    const paths: string[] = [];
    const cfgL = prof(relay.origin, { hubId: "group", hubEndpoints: [relay, lan], hubSpkiSHA256: pin });
    vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
      paths.push(url.pathname);
      const h = new Headers(init.headers);
      if (url.pathname === "/api/cluster/node/status") return new Response(null, { status: 404 });
      if (url.pathname === "/_kulo/cluster/status") {
        expect(h.has("authorization")).toBe(false);
        return new Response(null, { status: 401 });
      }
      expect(h.get("authorization")).toBe(`Bearer ${cfgL.clientToken}`);
      return Response.json({ role: "joined", currentDeviceId: cfgL.deviceId, hubId: id });
    }));
    const sLeg = mkSel(cfgL, relay.origin);
    expect((await sLeg.probeBetterRoute())?.origin).toBe(lan.origin);
    expect(paths).toEqual(["/api/cluster/node/status", "/_kulo/cluster/status", "/api/devices"]);
    id = "other";
    expect(await sLeg.probeBetterRoute()).toBeUndefined();

    const emptyDev = vi.fn(async (u: URL) =>
      (u.pathname === "/api/devices" ? Response.json({}) : new Response(null, { status: 404 })),
    );
    vi.stubGlobal("fetch", emptyDev);
    expect(await mkSel(prof(lan.origin), lan.origin).isPrimaryCurrentlyReachable()).toBe(true);
    expect(emptyDev).toHaveBeenCalledTimes(3);
  });
});

describe("Grok Bot explicit local CDP boundary & nonce observation", () => {
  type Entry = {
    id: string, kind: string, role?: string, content?: string,
    clientNonce?: string, message?: { type: string, content: string },
  };
  type Row = { id: string, isRunning?: boolean, runningSessionIds?: string[] };
  type Send = { agentId: string, prompt: string, attachments: unknown[], onNonceAssigned: (v: { nonce: string }) => void };
  type DesktopOpts = {
    socketUrl?: (p: number) => string, redirect?: boolean, dropSendReply?: boolean,
    busy?: boolean, onSend?: (r: Send, e: Entry[], row: Row) => void | Promise<void>,
  };

  async function desktop(opts: DesktopOpts = {}) {
    const id = "exact-bot-id";
    const selected: Entry[] = [
      { id: "ou0", kind: "message", role: "user", content: "private old" },
      { id: "oa0", kind: "message", role: "assistant", content: "private history must not leak" },
    ];
    const row: Row = { id, isRunning: opts.busy ?? false, runningSessionIds: [] };
    const rows = new Map([[id, row], ["other-bot", { id: "other-bot" }]]);
    const reads: string[] = [];
    const sends: Send[] = [];
    const interrupts: unknown[] = [];
    const methods: string[] = [];
    const stats = { rosterReads: 0, releases: 0, connections: 0 };
    const stores = {
      roster: {
        createAgent: throwErr("no create"),
        interruptAgentRun: (v: unknown) => interrupts.push(v),
        snapshots: {
          get: () => {
            stats.rosterReads += 1;
            return { agentsById: rows };
          },
        },
      },
      transcript: {
        snapshotsFor: (bot: string) => {
          reads.push(bot);
          if (bot !== id) throw new Error("unrelated");
          return { get: () => ({ loadState: "ready", entries: selected }) };
        },
        observeEntries: (bot: string) => {
          if (bot !== id) throw new Error("unrelated");
          return () => stats.releases++;
        },
        load: throwErr("no load"),
        loadOlder: throwErr("no loadOlder"),
      },
      sendJournal: {
        sendPrompt: async (req: Send) => {
          sends.push(req);
          if (req.agentId !== id) throw new Error("wrong Bot");
          if (opts.onSend) return opts.onSend(req, selected, row);
          req.onNonceAssigned({ nonce: "owned-nonce" });
          selected.push(
            { id: "ou", kind: "message", role: "user", content: req.prompt, clientNonce: "owned-nonce" },
            { id: "or", kind: "send-message", message: { type: "text", content: "Kulo owned result" } },
          );
        },
      },
    };
    const page = vm.createContext({ setTimeout, clearTimeout, console });
    page.window = page;
    page.document = {
      body: { __reactFiber$test: { memoizedProps: { value: stores }, return: null } }, querySelectorAll: () => [],
    };
    const srv = await createMockHttpServer(() => (opts.redirect
      ? { status: 302, headers: { Location: "http://192.0.2.1:9333/json/list" } }
      : [{
          type: "page", title: "Grok Bot",
          url: "file:///Applications/Grok%20Bot.app/Contents/Resources/app.asar/renderer/index.html",
          webSocketDebuggerUrl: opts.socketUrl?.(srv.port) ?? `ws://127.0.0.1:${srv.port}/devtools/page/main`,
        }]
    ));
    const wss = new WebSocketServer({ server: srv.server });
    wss.on("connection", (ws) => {
      stats.connections += 1;
      ws.on("message", async (raw) => {
        type Rpc = { id: number, method: string, params?: { expression?: string } };
        const msg = JSON.parse(raw.toString()) as Rpc;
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
          }
        } else return ws.send(JSON.stringify({ id: msg.id, error: { message: "unsupported" } }));
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, result }));
      });
    });
    registerCleanup(() => {
      for (const c of wss.clients) c.terminate();
      return new Promise<void>((r) => wss.close(() => r()));
    });
    const binding: ExternalAgentBinding = {
      kind: "grok-bot", envId: "local-test", agentRef: id, cdpUrl: srv.origin, experimental: true,
    };
    return { binding, reads, sends, interrupts, methods, stats, requests: () => srv.requests.map((r) => r.url) };
  }

  function makeCtx(binding: ExternalAgentBinding, over: Partial<ExternalDriverContext> = {}) {
    let done!: (v: { state: string, error?: string }) => void;
    const completion = new Promise<{ state: string, error?: string }>((r) => {
      done = r;
    });
    const ctx: ExternalDriverContext = {
      binding, executable: "", cwd: "/work", readOnly: false, prompt: "Return Kulo result", timeoutMs: 6000, servers: [],
      pipe: vi.fn(rejectErr("no pipe")), event: vi.fn(), session: vi.fn(), submitted: vi.fn(),
      complete: vi.fn((state, error) => done({ state, error })), permission: vi.fn(rejectErr("no perm")), ...over,
    };
    return { ctx, completion };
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
      "127.0.0.1:9333/json/list", "127.0.0.1:9333/#debug", "[::ffff:127.0.0.1]:9333", "[::1]:0",
    ].map(toHttp);
    for (const cdpUrl of badUrls) {
      const r = await detectGrok({ kind: "grok-bot", envId: "t", agentRef: "bot", experimental: true, cdpUrl });
      expect(r.installed, cdpUrl).toBe(false);
      expect(r.error).not.toContain("canary");
    }

    const f = await desktop();
    expect(await detectGrok(f.binding)).toMatchObject({
      installed: true, authenticated: null, models: [],
      capabilities: { resume: false, cancel: false, permissions: false, collaboration: false, terminalEvidence: "observed" },
    });
    expect(f.requests()).toEqual(["/json/list"]);
    expect(f.methods).toEqual(["Runtime.getIsolateId"]);
    expect(f.stats.rosterReads).toBe(0);
    expect(f.reads).toEqual([]);
    expect(f.sends).toEqual([]);

    const badDesks = [
      await desktop({ socketUrl: () => "ws://192.0.2.1:9333/devtools/page/w" }),
      await desktop({ socketUrl: (p) => `ws://127.0.0.1:${p + 1}/devtools/page/w` }),
      await desktop({ redirect: true }),
    ];
    for (const bad of badDesks) {
      expect((await detectGrok(bad.binding)).installed).toBe(false);
      expect(bad.stats.connections).toBe(0);
    }

    const clean = await desktop();
    expect((await detectGrok({ ...clean.binding, experimental: false })).installed).toBe(false);
    expect((await detectGrok({ ...clean.binding, agentRef: "" })).installed).toBe(false);
    const optGuards: Array<[Partial<ExternalDriverContext>, string]> = [
      [{ modelId: "grok" }, "model selection"],
      [{ thinkingLevel: "high" }, "thinking level"],
      [{ sessionId: "s" }, "resume"],
    ];
    for (const [over, err] of optGuards) await expect(openDriver(makeCtx(clean.binding, over).ctx)).rejects.toThrow(err);
    expect(clean.requests()).toEqual([]);
    await expect(openDriver(makeCtx({ ...clean.binding, agentRef: "Wrong" }).ctx)).rejects.toThrow("exact idle Bot");
    expect(clean.sends).toEqual([]);
  });

  it("isolates nonce-scoped replies, guards busy/ambiguous turns, and refuses unowned cancel", async () => {
    const f = await desktop();
    const c1 = makeCtx(f.binding);
    await openDriver(c1.ctx);
    const out = await c1.completion;
    expect(out).toMatchObject({ state: "uncertain" });
    expect(out.error).toContain("main Agent acceptance");
    expect(msgEvents(c1.ctx)).toEqual([["message", "Kulo owned result"]]);
    expect(f.reads.every((x) => x === f.binding.agentRef)).toBe(true);
    expect(f.sends).toEqual([expect.objectContaining({ agentId: f.binding.agentRef, attachments: [], prompt: c1.ctx.prompt })]);
    expect(c1.ctx.submitted).toHaveBeenCalledTimes(1);
    expect(c1.ctx.session).not.toHaveBeenCalled();
    expect(c1.ctx.pipe).not.toHaveBeenCalled();
    expect(c1.ctx.permission).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.stats.releases).toBe(1));

    const busy = await desktop({ busy: true });
    const cBusy = makeCtx(busy.binding);
    await expect(openDriver(cBusy.ctx)).rejects.toThrow("exact idle Bot");
    expect(busy.sends).toEqual([]);
    expect(cBusy.ctx.submitted).not.toHaveBeenCalled();

    const uMsg = (id: string, content: string, clientNonce?: string): Entry =>
      ({ id, kind: "message", role: "user", content, ...(clientNonce ? { clientNonce } : {}) });
    const aMsg: Entry = { id: "a1", kind: "message", role: "assistant", content: "no" };
    const uncertainCases: DesktopOpts[] = [
      {
        onSend: (r, e) => {
          e.push(uMsg("u", r.prompt, "other"), aMsg);
        },
      },
      ...(["wrong-prompt", "duplicate-nonce", "new-user"] as const).map((v): DesktopOpts => ({
        onSend: (r, e) => {
          r.onNonceAssigned({ nonce: "owned-nonce" });
          e.push(uMsg("u1", v === "wrong-prompt" ? "other" : r.prompt, "owned-nonce"));
          if (v === "duplicate-nonce") e.push(uMsg("u2", r.prompt, "owned-nonce"));
          if (v === "new-user") e.push(uMsg("u3", "another"));
          e.push(aMsg);
        },
      })),
      { dropSendReply: true },
    ];
    for (const opts of uncertainCases) {
      const fx = await desktop(opts);
      const cx = makeCtx(fx.binding);
      await openDriver(cx.ctx);
      expect((await cx.completion).state).toBe("uncertain");
      expect(fx.sends).toHaveLength(1);
      expect(msgEvents(cx.ctx)).toEqual([]);
    }

    const run = await desktop({
      onSend: (r, e, row) => {
        r.onNonceAssigned({ nonce: "owned-nonce" });
        e.push(uMsg("u", r.prompt, "owned-nonce"));
        row.isRunning = true;
        row.runningSessionIds = ["unproven"];
      },
    });
    const cRun = makeCtx(run.binding);
    const drv = await openDriver(cRun.ctx);
    await expect(drv.cancel()).rejects.toThrow("Kulo-owned native session");
    expect(run.interrupts).toEqual([]);
    expect(cRun.ctx.complete).not.toHaveBeenCalledWith("cancelled", expect.anything());
    drv.close();
    await vi.waitFor(() => expect(run.stats.releases).toBe(1));
    expect(run.interrupts).toEqual([]);
  });
});
