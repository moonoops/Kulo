import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import * as transport from "../packages/hub/src/http-transport.js";
import { probeOpenAICompatibleGateway } from "../packages/hub/src/models.js";
import { API_KEY_ORIGIN_ENV, KuloProviderManager } from "../packages/hub/src/providers.js";
import { useTempDir } from "./helpers/temp-env.js";

const go = "https://opencode.ai/inference/go/openai/v1";
const session = "x-opencode-session";
const id = "deepseek-v4.1-flash";
const context = { messages: [{ role: "user" as const, content: "ping", timestamp: 1 }] };

// Capture the request after Pi's auth and protocol adapters. No live model or user credentials.
function capture(baseUrl: string, api: "openai-responses" | "openai-completions", gateway = false) {
  const manager = new KuloProviderManager({ stateDir: useTempDir("kulo-go-") });
  const provider = gateway ? "kulo-gateway" : "api-go";
  vi.spyOn(manager.credentials, "read").mockResolvedValue({
    type: "api_key", key: "fixture", env: { [API_KEY_ORIGIN_ENV]: new URL(baseUrl).origin },
  });
  const models = [{ id, reasoning: false }];
  manager.syncProviders({
    ...resolveHubConfig().model, defaultProvider: provider, defaultModel: id, baseUrl, apiMode: api,
    gatewayDisabled: !gateway, gatewayModels: gateway ? models : [],
    customProviders: gateway ? [] : [{ id: provider, name: "Test", baseUrl, api, models }],
  }, {});
  const model = manager.models.getModel(provider, id)!;
  const sent: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    sent.push(new Request(input, init));
    return Response.json({ error: { message: "captured" } }, { status: 400 });
  };
  return { models: manager.models, model, sent, options: { fetch, cacheRetention: "none" as const } };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("OpenCode Go request routing", () => {
  it.each(["openai-responses", "openai-completions"] as const)("isolates one-shot %s calls without enabling prompt caching", async api => {
    const { models, model, options, sent } = capture(go, api);
    await models.completeSimple(model, context, options);
    await models.complete(model, context, options);
    expect(sent).toHaveLength(2);
    const ids = sent.map(r => r.headers.get(session));
    expect(ids.every(Boolean)).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
    for (const request of sent) expect(await request.json()).not.toHaveProperty("prompt_cache_key");
    expect(options).not.toHaveProperty("sessionId");
  });

  it("keeps a stable conversation and respects explicit headers on the gateway", async () => {
    const { models, model, options, sent } = capture(go, "openai-responses", true);
    await models.completeSimple(model, context, { ...options, sessionId: "thread-a" });
    await models.complete(model, context, { ...options, sessionId: "thread-a" });
    await models.completeSimple(model, context, { ...options, headers: { "X-OpenCode-Session": "provided" } });
    expect(sent.map(r => r.headers.get(session))).toEqual(["thread-a", "thread-a", "provided"]);
  });

  it("uses a separate session for each settings probe, leaving model discovery alone", async () => {
    const requests: Request[] = [];
    vi.spyOn(transport, "modelFetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      requests.push(req);
      return Response.json(req.method === "GET" ? { data: [{ id }] } : {});
    });
    const cfg = { ...resolveHubConfig().model, apiMode: "openai-responses" as const, baseUrl: go, defaultModel: id };
    for (let i = 0; i < 2; i++) expect((await probeOpenAICompatibleGateway(cfg, { apiKey: "fixture" })).ok).toBe(true);
    const headers = requests.map(r => r.headers.get(session));
    expect(headers).toEqual([null, expect.any(String), null, expect.any(String)]);
    expect(headers[1]).not.toBe(headers[3]);
  });

  it.each([
    "https://opencode.ai/inference/openai/v1", "https://opencode.ai/inference/go-other/v1",
    "https://opencode.ai.example.org/inference/go/openai/v1", "http://opencode.ai/inference/go/openai/v1",
  ])("does not add a one-shot session to %s", async baseUrl => {
    const { models, model, options, sent } = capture(baseUrl, "openai-responses");
    await models.completeSimple(model, context, options);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.has(session)).toBe(false);
  });
});
