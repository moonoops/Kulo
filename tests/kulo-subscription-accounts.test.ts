import { zstdDecompressSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { isConversationModel, type OAuthSessionView, type ProviderCatalogItem } from "@kulo/protocol";
import { startKuloHubServer } from "@kulo/hub";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { validateSubscriptionModelTemplates } from "../packages/hub/src/provider-connections.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { spyAmbientCompletion } from "./helpers/ambient-stream.js";
import { makeOAuthCred } from "./helpers/domain-fixtures.js";
import { defaultMockExternalClient } from "./helpers/mock-external-worker.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubApiClient } from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { autoCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const vendor = "openai-codex";
function credential(tag: string) {
  // Codex reads the account from the credential for discovery and the token
  // payload for inference. The SDK must be able to exercise both paths.
  const accountId = `account-${tag}`;
  const claims = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    "https://api.openai.com/profile": { email: `user-${tag}@example.com` },
  })).toString("base64url");
  return makeOAuthCred(`fixture-access-${tag}.${claims}.fixture`, `fixture-refresh-${tag}`, Date.now() + 3_600_000, { accountId });
}
const upstream = vi.fn<(request: Request) => Response | Promise<Response>>();
const chatCatalog = (slug: string) => Response.json({ models: [{ slug, visibility: "list", display_name: "Chat" }] });
const chatProviders = [
  { id: "openai", url: "https://api.openai.com/v1/models", api: "openai-responses" },
  { id: vendor, url: "https://chatgpt.com/backend-api/codex/models?client_version=0.179.0", api: "openai-codex-responses" },
];

function checkRequest(request: Request, url: string, tag: string, codex = false) {
  expect(request.method).toBe("GET");
  expect(request.url).toBe(url);
  expect(request.redirect).toBe("error");
  expect(request.headers.get("authorization") === `Bearer ${credential(tag).access}`).toBe(true);
  expect(request.headers.get("ChatGPT-Account-Id")).toBe(codex ? `account-${tag}` : null);
}

beforeEach(() => {
  // Only the in-process Hub may use a real socket. Keep proxy transports from
  // bypassing the fetch mock when the developer has a local proxy configured.
  const env = ["OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
  stubEnv(Object.fromEntries(env.flatMap(k => [[k, ""], [k.toLowerCase(), ""]])));
  upstream.mockReset().mockImplementation(() => chatCatalog("gpt-5.6-luna"));
  const local = globalThis.fetch;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    return request.url.startsWith("http://127.0.0.1:") ? local(request) : upstream(request);
  });
  autoCleanup(() => { fetch.mockRestore(); });
});

// Keep the SDK login, credential locking and request resolution intact. Stub only
// the interactive identity exchange, before the new provider starts the flow.
function fakeExchange(manager: KuloProviderManager) {
  const login = manager.models.login.bind(manager.models);
  let count = 0;
  vi.spyOn(manager.models, "login").mockImplementation(async (id, ...args) => {
    const oauth = manager.models.getProvider(id)!.auth.oauth!;
    const exchange = vi.spyOn(oauth, "login").mockResolvedValue(credential(String(++count)));
    try { return await login(id, ...args); }
    finally { exchange.mockRestore(); }
  });
}

// Keep the real SDK's publication, cache and abort behavior. Hold only the
// simulated account's catalog so the first client poll is deterministic.
async function slowCatalog() {
  const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-catalog-") });
  fakeExchange(pm);
  let release!: (r: Response) => void;
  const reply = new Promise<Response>(resolve => { release = resolve; });
  upstream.mockImplementation(() => reply);
  const session = await pm.startOAuthLogin("radius", "Kulo", { create: true, name: "Dynamic" });
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
  const view = () => pm.getOAuthSession(session.sessionId)!;
  const finish = () => release(Response.json({
    baseUrl: "https://radius.pi.dev",
    models: [{ id: "mock-chat", name: "Test", input: ["text"], maxTokens: 2048, contextWindow: 8192,
      reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  }));
  return { pm, session, view, finish, fail: () => release(new Response(null, { status: 503 })) };
}

describe("independent subscription connections", () => {
  it("lists SDK chat presets on authenticated static subscriptions without turning them into saved models", async () => {
    const stateDir = useTempDir("kulo-static-catalog-");
    const manager = new KuloProviderManager({ stateDir });
    fakeExchange(manager);
    const subscriptions = manager.models.getProviders().filter(p => p.auth.oauth && !p.refreshModels);
    expect(subscriptions.length).toBeGreaterThan(0);
    expect(subscriptions.map(p => p.id)).not.toContain(vendor);
    expect(subscriptions.map(p => p.id)).not.toContain("openai");
    for (const p of subscriptions) {
      expect((await manager.getProviderCatalogItem(p.id)).models).toEqual([]);
      const session = await manager.startOAuthLogin(p.id, "Kulo", { create: true, name: p.name });
      expect(session.status).toBe("completed");
      const current = await manager.getProviderCatalogItem(session.providerId);
      expect(current).toMatchObject({ authenticated: true, supportsModelDiscovery: false, modelCatalogSource: "preset", configuredModels: [] });
      expect(current.models.map(m => m.id), p.id).toEqual(p.getModels().filter(isConversationModel).map(m => m.id));
      expect(current.models.length).toBeGreaterThan(0);
    }
    const { providerId } = await manager.startOAuthLogin(subscriptions[0]!.id);
    const account = (await manager.listCatalog()).find(p => p.oauthProviderId === providerId)!;
    const ids = manager.models.getModels(providerId).filter(isConversationModel).map(m => m.id);
    expect((await manager.getProviderCatalogItem(providerId)).models.map(m => m.id)).toEqual(ids);
    expect((await manager.startOAuthLogin(account.id)).status).toBe("completed");
    const restored = new KuloProviderManager({ stateDir });
    await restored.restoreOfflineCache();
    expect((await restored.getProviderCatalogItem(account.id)).models.map(m => m.id)).toEqual(ids);
    expect(await restored.logout(account.id)).toBeNull();
    expect((await restored.getProviderCatalogItem(providerId)).models.map(m => m.id)).toEqual(ids);
    expect((await restored.logout(providerId))?.models).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(chatProviders)("uses the live $id catalog for both original and named accounts", async ({ id, url, api }) => {
    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-live-catalog-") });
    fakeExchange(pm);
    const slug = "gpt-upstream-new";
    expect(pm.models.getModel(id, slug)).toBeUndefined();
    upstream.mockImplementationOnce(() => chatCatalog("gpt-personal")).mockImplementationOnce(() => Response.json({
      models: [
        { slug, display_name: "New chat", visibility: "list", context_window: 1_000_000, max_input_tokens: 182400, input_modalities: ["text"],
          supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }] },
        { slug: "gpt-hidden", visibility: "hide" },
        { slug: "gpt-5.6-luna", display_name: "Luna", visibility: "list" },
      ],
    }));
    expect((await pm.startOAuthLogin(id)).status).toBe("completed");
    const account = await pm.startOAuthLogin(id, "Kulo", { create: true, name: "Work" });
    expect(account.status).toBe("completed");
    expect(upstream).toHaveBeenCalledTimes(2);
    checkRequest(upstream.mock.calls[0]![0], url, "1", id === vendor);
    checkRequest(upstream.mock.calls[1]![0], url, "2", id === vendor);
    const work = account.providerId;
    const current = await pm.getProviderCatalogItem(work);
    expect(current).toMatchObject({
      authenticated: true, supportsModelDiscovery: true, modelCatalogSource: "remote", configuredModels: [],
      models: [{ id: slug, name: "New chat", contextWindow: 182400, maxInputTokens: 182400, api }, { id: "gpt-5.6-luna", name: "Luna" }],
    });
    const model = pm.models.getModel(work, slug)!;
    expect(model).toMatchObject({ id: slug, provider: work, api, input: ["text"], contextWindow: 182400,
      reasoning: true, thinkingLevelMap: { low: null, medium: "medium", high: "high" } });
    expect((await pm.models.getAuth(model))?.auth.apiKey).toBe(credential("2").access);
    expect(pm.models.getModel(id, slug)).toBeUndefined();
    expect(pm.models.getModel(work, "gpt-personal")).toBeUndefined();
    expect(await pm.getProviderCatalogItem(id)).toMatchObject({
      modelCatalogSource: "remote", supportsModelDiscovery: true, models: [{ id: "gpt-personal" }],
    });
    upstream.mockImplementationOnce(() => chatCatalog("gpt-replaced"));
    expect((await pm.startOAuthLogin(work)).status).toBe("completed");
    checkRequest(upstream.mock.calls[2]![0], url, "3", id === vendor);
    expect((await pm.getProviderCatalogItem(work)).models.map(m => m.id)).toEqual(["gpt-replaced"]);
    expect(pm.models.getModel(work, slug)).toBeUndefined();
    expect(await pm.logout(work)).toBeNull();
    expect((await pm.getProviderCatalogItem(id)).models.map(m => m.id)).toEqual(["gpt-personal"]);
    expect((await pm.logout(id))?.models).toEqual([]);
  });

  it.each(chatProviders)("recovers $id after errors and empty results without inventing available models", async ({ id }) => {
    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-catalog-retry-") });
    fakeExchange(pm);
    upstream.mockImplementationOnce(() => new Response("private-body", { status: 401 }))
      .mockImplementationOnce(() => new Response("private-body", { status: 503 }))
      .mockImplementationOnce(() => Response.json({ models: [] }))
      .mockImplementationOnce(() => chatCatalog("gpt-recovered"));
    const session = await pm.startOAuthLogin(id, "Kulo", { create: true, name: "Work" });
    const key = session.providerId;
    expect(session.status).toBe("completed");
    expect(session.infoMessages.length).toBeGreaterThan(0);
    expect(JSON.stringify(session)).not.toContain("private-body");
    expect(await pm.getProviderCatalogItem(key)).toMatchObject({ authenticated: true, supportsModelDiscovery: true, modelCatalogSource: "configured", models: [] });
    const retry = pm.refreshProvider(key);
    await expect(retry).rejects.toThrow("503");
    await expect(retry).rejects.not.toThrow("private-body");
    expect(await pm.getProviderCatalogItem(key)).toMatchObject({ authenticated: true, models: [] });
    expect(await pm.refreshProvider(key)).toMatchObject({ authenticated: true, modelCatalogSource: "remote", models: [] });
    expect(await pm.refreshProvider(key)).toMatchObject({
      authenticated: true, modelCatalogSource: "remote", models: [{ id: "gpt-recovered" }],
    });
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it.each(chatProviders)("restores $id offline and loads the remote catalog separately from saved models", async ({ id, url }) => {
    const stateDir = useTempDir("kulo-catalog-reopen-");
    const pm = new KuloProviderManager({ stateDir });
    fakeExchange(pm);
    const { providerId } = await pm.startOAuthLogin(id, "Kulo", { create: true, name: "Work" });
    await pm.credentials.modify(providerId, async cur => ({ ...cur!, expires: 1 }));
    upstream.mockClear().mockImplementation(() => chatCatalog("gpt-after-restart"));
    const restored = new KuloProviderManager({ stateDir });
    restored.syncProviders({
      ...resolveHubConfig().model, customProviders: [], gatewayDisabled: true, defaultProvider: "", defaultModel: "",
      subscriptionModels: { [providerId]: [{ id: "gpt-saved" }] },
    }, {});
    await restored.restoreOfflineCache();
    expect(upstream).not.toHaveBeenCalled();
    const oauth = restored.models.getProvider(providerId)!.auth.oauth!;
    const rotate = vi.spyOn(oauth, "refresh").mockResolvedValue(credential("renewed"));
    const read = async () => (await restored.listCatalog()).find(p => p.id === providerId);
    const [current, concurrent] = await Promise.all([read(), read()]);
    expect(concurrent).toEqual(current);
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(1);
    checkRequest(upstream.mock.calls[0]![0], url, "renewed", id === vendor);
    expect(current).toMatchObject({
      modelCatalogSource: "remote", models: [{ id: "gpt-after-restart" }], configuredModels: [{ id: "gpt-saved" }],
    });
    expect(restored.models.getModel(providerId, "gpt-saved")?.provider).toBe(providerId);
  });

  it.each([
    ["openrouter", "https://openrouter.ai/api/v1/models/user", "new-vendor/upstream-chat"],
    ["kimi-coding", "https://api.kimi.com/coding/v1/models", "k3"],
    ["meta", "https://api.meta.ai/v1/models", "muse-ember-1.0"],
    ["xai", "https://api.x.ai/v1/models", "grok-4.3"],
  ])("requests the signed-in user's model list for %s", async (id, url, slug) => {
    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-user-catalog-") });
    fakeExchange(pm);
    upstream.mockImplementation(() => Response.json({ data: [{ id: slug }] }));
    const account = await pm.startOAuthLogin(id, "Kulo", { create: true, name: "Work" });
    expect(account.status).toBe("completed");
    expect(upstream).toHaveBeenCalledTimes(1);
    checkRequest(upstream.mock.calls[0]![0], url, "1");
    expect(() => validateSubscriptionModelTemplates({ [account.providerId]: [{ id: slug }] })).not.toThrow();
    expect(await pm.getProviderCatalogItem(account.providerId)).toMatchObject({
      authenticated: true, modelCatalogSource: "remote", supportsModelDiscovery: true, models: [{ id: slug }],
    });
  });

  it("waits for a dynamic catalog before signaling completion, without accepting a second login", async () => {
    const { pm, session, view, finish } = await slowCatalog();
    expect(view().status).toBe("pending");
    await expect(pm.startOAuthLogin(session.providerId)).rejects.toMatchObject({ status: 409 });
    await expect(pm.startOAuthLogin("radius", "Kulo", { create: true, name: "dynamic" })).rejects.toMatchObject({ status: 409 });
    finish();
    await vi.waitFor(() => expect(view().status).toBe("completed"));
    const current = await pm.getProviderCatalogItem(session.providerId);
    expect(current).toMatchObject({ authenticated: true, modelCatalogSource: "remote", models: [{ id: "mock-chat" }] });
  });

  it.each(["close", "logout", "failure", "timeout"])("settles a pending catalog on %s without rolling back authentication", async mode => {
    const deadline = new AbortController();
    if (mode === "timeout") {
      const normal = AbortSignal.timeout.bind(AbortSignal);
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 30_000 ? deadline.signal : normal(ms));
      autoCleanup(() => { timeout.mockRestore(); });
    }
    const { pm, session, view, finish, fail } = await slowCatalog();
    expect(view().status).toBe("pending");
    if (mode === "logout") await pm.logout(session.providerId);
    if (mode === "close") pm.cancelOAuthSession(session.sessionId);
    if (mode === "failure") fail();
    if (mode === "timeout") deadline.abort();
    const expected = mode === "logout" ? "cancelled" : "completed";
    await vi.waitFor(() => expect(view().status).toBe(expected));
    finish();
    if (mode === "logout") {
      expect(pm.models.getProvider(session.providerId)).toBeUndefined();
      expect(await pm.credentials.read(session.providerId)).toBeUndefined();
    } else {
      expect((await pm.models.checkAuth(session.providerId))?.type).toBe("oauth");
      if (mode !== "close") expect(view().infoMessages.length).toBeGreaterThan(0);
    }
    expect(view().status).toBe(expected);
  });

  it("uses the primary Agent's subscription for foreground extraction and never substitutes the global or background account", async () => {
    const hub = await openTestHub({ config: {
      stateDir: useTempDir("kulo-foreground-"), enableLocalEnv: false,
      model: { defaultProvider: "", defaultModel: "", gatewayDisabled: true },
    } });
    autoCleanup(() => hub.close());
    const pm = hub._rt.providerManager!;
    fakeExchange(pm);
    const create = async (name: string) => (await pm.startOAuthLogin("openai", "Kulo", { create: true, name })).providerId;
    const a = await create("First"), b = await create("Second");
    const id = pm.models.getModels(a).find(m => m.api === "openai-responses")!.id;
    await hub.updateSettingsBlock("model", hub.getSettingsView().blocks.model.revision, {
      defaultProvider: a, defaultModel: id, subscriptionModels: { [a]: [{ id }], [b]: [{ id }] },
    });
    const [root] = await hub.collaboration.listAgents();
    await hub.collaboration.saveAgent({ ...root!, assistant: { defaultProvider: b, defaultModel: id, thinkingLevel: "off" } });
    expect(hub.getSettingsView().blocks.model.value.defaultProvider).toBe(a);
    const send = spyAmbientCompletion(pm.models).mockImplementation(async (model, _context, opts) => {
      await opts?.onPayload?.({}, model);
      return fauxAssistantMessage("ok");
    });
    const extract = (allow: boolean) => hub.ambientModel.completeZeroToolMultimodalJson(
      { systemPrompt: "JSON", userText: "sample", preferMainModel: true }, { canUseCloud: () => allow },
    );
    await expect(extract(false)).rejects.toMatchObject({ code: "ambient_cloud_fallback_disallowed" });
    await expect(extract(true)).resolves.toBe("ok");
    expect(send.mock.calls.map(([m]) => m.provider)).toEqual([b]);
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: a, modelId: id });
    await hub.logoutProvider(b);
    await expect(extract(true)).rejects.toMatchObject({ code: "assistant_model_unavailable" });

    // The background service has no ACP execution permission, even for an explicit foreground request.
    const external = defaultMockExternalClient({ kind: "antigravity" });
    external.capabilities!.mainBrain = true;
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloSettingsDoc)).externalClients = { [external.id]: external };
    }, BG);
    const [current] = await hub.collaboration.listAgents();
    await hub.collaboration.saveAgent({ ...current!, assistant: {
      defaultModel: "", thinkingLevel: "medium",
      mainBrain: { provider: "acp:antigravity", clientId: external.id, modelId: external.models[0]!.id, thinkingLevel: "medium" },
    } });
    await expect(extract(true)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(chatProviders)("streams a new $id model with the selected connection on callbacks and replies", async ({ id, api }) => {
    const manager = new KuloProviderManager({ stateDir: useTempDir("kulo-subscription-wire-") });
    fakeExchange(manager);
    upstream.mockImplementation(() => chatCatalog("gpt-upstream-wire"));
    const exchange = async (name: string) => {
      const login = await manager.startOAuthLogin(id, "Kulo", { create: true, name });
      expect(login.status).toBe("completed");
      return login.providerId;
    };
    const a = await exchange("ChatGPT A");
    const b = await exchange("ChatGPT B");
    await expect(manager.renameSubscription(b, "chatgpt a")).rejects.toThrow("重复");
    const model = manager.models.getModel(a, "gpt-upstream-wire")!;
    expect(model?.api).toBe(api);
    const sse = [
      { type: "response.created", response: { id: "r1" } },
      { type: "response.completed", response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } },
    ].map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
    await Promise.all([a, b].map(async (provider, n) => {
      const target = manager.models.getModel(provider, model.id)!;
      let payload: unknown, selected: string | undefined, authorized = false;
      const options = {
        maxTokens: 42, temperature: 0.4, maxRetries: 0, signal: AbortSignal.timeout(5_000), transport: "sse" as const,
        onPayload: (_body: unknown, m: { provider: string }) => { selected = m.provider; },
        fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(url, init);
          authorized = req.headers.get("authorization") === `Bearer ${credential(String(n + 1)).access}`;
          payload = req.headers.get("content-encoding") === "zstd"
            ? JSON.parse(zstdDecompressSync(new Uint8Array(await req.arrayBuffer())).toString())
            : await req.json();
          return new Response(sse, { headers: { "content-type": "text/event-stream" } });
        },
      };
      const context = { messages: [{ role: "user" as const, content: "test", timestamp: Date.now() }] };
      const stream = n ? manager.models.streamSimple(target, context, options) : manager.models.stream(target, context, options);
      for await (const event of stream) if ("partial" in event) expect(event.partial.provider).toBe(provider);
      const result = await stream.result();
      expect(result, result.errorMessage).toMatchObject({ provider, stopReason: "stop" });
      expect(authorized).toBe(true);
      expect(selected).toBe(provider);
      expect(payload).toMatchObject({ model: model.id });
      if (id === "openai") {
        expect(payload).not.toHaveProperty("max_output_tokens");
        expect(payload).not.toHaveProperty("temperature");
      }
    }));
  });

  it("uses the selected credential for the same model across login, rename, re-login, restart and removal", async () => {
    const stateDir = useTempDir("kulo-subscriptions-");
    const config = { stateDir, authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false };
    const hub = await openTestHub({ config });
    const closeHub = autoCleanup(() => hub.close());
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false });
    const closeServer = autoCleanup(() => server.close());
    const api = createHubApiClient(server.url);
    const manager = hub._rt.providerManager!;
    fakeExchange(manager);
    const start = async (id: string, body?: object) => {
      const response = await api.post<{ session: OAuthSessionView }>(`/api/providers/${id}/oauth/start`, body);
      expect(response.status).toBe(200);
      const session = response.data.session;
      await vi.waitFor(() => expect(manager.getOAuthSession(session.sessionId)?.status).toBe("completed"));
      return session.providerId;
    };
    const create = (name: string) => start(vendor, { create: true, name });
    expect(await start(vendor)).toBe(vendor);
    const a = await create("日常");
    const b = await create("后台");
    expect(new Set([vendor, a, b]).size).toBe(3);
    const rename = (id: string, name: string) => api.post(`/api/providers/${id}/rename`, { name });
    expect((await rename(a, "后台")).status).toBe(409);
    expect((await rename(a, " 个人 ")).status).toBe(200);
    expect((await rename(vendor, "原订阅")).status).toBe(200);
    expect((await rename(b, " ")).status).toBe(400);
    expect((await api.post(`/api/providers/${vendor}/oauth/start`, { create: "true" })).status).toBe(400);
    expect((await api.post(`/api/providers/${a}/oauth/start`, { create: true })).status).toBe(400);
    expect(await start(a)).toBe(a);
    const catalog = await api.get<{ providers: ProviderCatalogItem[] }>("/api/providers");
    expect(catalog.text).not.toContain("fixture-access-");
    expect(catalog.text).not.toContain("fixture-refresh-");
    expect(catalog.data.providers.filter((p) => p.oauthProviderId === vendor)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a, name: "个人", authenticated: true, supportsApiKey: false, builtin: true, oauthAccountLabel: "user-4@example.com" }),
      expect.objectContaining({ id: b, name: "后台", authType: "oauth", oauthAccountLabel: "user-3@example.com" }),
    ]));
    const id = manager.models.getModels(vendor)[0]!.id;
    const verify = async (pm: KuloProviderManager) => {
      for (const [key, tag, name] of [[vendor, "1", "原订阅"], [a, "4", "个人"], [b, "3", "后台"]] as const) {
        expect(pm.models.getProvider(key)?.name).toBe(name);
        const model = pm.models.getModel(key, id)!;
        expect(model.provider).toBe(key);
        expect((await pm.models.getAuth(model))?.auth.apiKey).toBe(credential(tag).access);
      }
    };
    await verify(manager);
    const patch = { subscriptionModels: { [a]: [{ id: "gpt-test-a" }], [b]: [{ id: "gpt-test-b" }] } };
    const revision = () => hub.getSettingsView().blocks.model.revision;
    await hub.updateSettingsBlock("model", revision(), patch);
    const bg = "/api/assistant/background-model";
    expect((await api.post(bg, { mode: "kulo-provider", providerId: b, modelId: "gpt-test-b" })).status).toBe(200);
    expect((await api.post(bg, { mode: "off", onlyIfProviderId: a })).data).toMatchObject({
      backgroundModel: { mode: "kulo-provider", providerId: b, modelId: "gpt-test-b" },
    });
    expect((await api.post(bg, { mode: "off", onlyIfProviderId: b })).data).toMatchObject({ backgroundModel: { mode: "off" } });
    await expect(hub.updateSettingsBlock("model", revision(), { customProviders: [
      { id: a, name: "API", api: "openai-responses", baseUrl: "https://invalid.example/v1", models: [] },
    ] })).rejects.toThrow(/订阅/);
    await closeServer();
    await closeHub();
    const reopened = await openTestHub({ config });
    autoCleanup(() => reopened.close());
    const pm = reopened._rt.providerManager!;
    await verify(pm);
    expect(pm.models.getModel(a, "gpt-test-a")?.provider).toBe(a);
    expect(pm.models.getModel(a, "gpt-test-b")).toBeUndefined();
    expect(pm.models.getModel(b, "gpt-test-b")?.provider).toBe(b);
    await reopened.logoutProvider(a);
    expect(pm.models.getProvider(a)).toBeUndefined();
    expect(await pm.credentials.read(a)).toBeUndefined();
    expect((await pm.models.getAuth(b))?.auth.apiKey).toBe(credential("3").access);
    expect(pm.models.getProvider(vendor)?.name).toBe("原订阅");
  });

  it("persists the name across token rotation and disallows an API override even before restore", async () => {
    const stateDir = useTempDir("kulo-subscription-refresh-");
    const manager = new KuloProviderManager({ stateDir });
    fakeExchange(manager);
    const { providerId: id } = await manager.startOAuthLogin(vendor, "Kulo", { create: true, name: "工作" });
    const oauth = manager.models.getProvider(id)!.auth.oauth!;
    await manager.credentials.modify(id, async (cur) => ({ ...cur!, expires: 1 }));
    vi.spyOn(oauth, "refresh").mockResolvedValue(credential("rotated"));
    expect((await manager.models.getAuth(id))?.auth.apiKey).toBe(credential("rotated").access);
    const restarted = new KuloProviderManager({ stateDir });
    restarted.syncProviders({ ...resolveHubConfig().model, customProviders: [
      { id, name: "API", api: "openai-responses", baseUrl: "https://invalid.example/v1", models: [] },
    ] }, {});
    expect(restarted.models.getProvider(id)).toBeUndefined();
    await restarted.restoreOfflineCache();
    expect(restarted.models.getProvider(id)?.name).toBe("工作");
    expect((await restarted.models.getAuth(id))?.auth.apiKey).toBe(credential("rotated").access);
    expect(await restarted.resolveProbeApiKey(id, "https://invalid.example/v1")).toBeUndefined();
  });

  it("does not leave cancelled logins or destroy the original account", async () => {
    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-subscription-cancel-") });
    await pm.credentials.modify(vendor, async () => credential("old"));
    const session = await pm.startOAuthLogin(vendor, "Kulo", { create: true, name: "取消" });
    expect(session.status).toBe("pending");
    pm.cancelOAuthSession(session.sessionId);
    await vi.waitFor(() => expect(pm.models.getProvider(session.providerId)).toBeUndefined());
    expect((await pm.credentials.list()).map((c) => c.providerId)).toEqual([vendor]);
    expect((await pm.models.getAuth(vendor))?.auth.apiKey).toBe(credential("old").access);
  });
});
