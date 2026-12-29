import { createModels, fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import { ensureAssistantState, type AssistantBackgroundModelPersisted, type AssistantDurableState } from "../packages/hub/src/assistant-state.js";
import { spyAmbientCompletion } from "./helpers/ambient-stream.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const request = { systemPrompt: "system", userContent: "message" };
const image = { data: "cHJpdmF0ZQ==", mimeType: "image/jpeg" as const };
const media = { systemPrompt: "system", images: [image], userText: "photo" };
const denied = { code: "ambient_cloud_fallback_disallowed" };
const cloud = "https://api.deepseek.example/v1", lan = "http://192.168.1.20:11434/v1", local = "http://127.0.0.1:1234/v1";
const selected = { mode: "kulo-provider", providerId: "api-secondary", modelId: "secondary", revision: 7 } as const;

function fixture(cfg: AssistantBackgroundModelPersisted = { mode: "off", revision: 1 }, mainUrl = cloud, secondaryUrl = cloud) {
  const models = createModels();
  const main: Model<Api> = {
    id: "main", name: "Main", provider: "api-main", api: "openai-completions", input: ["text", "image"],
    baseUrl: mainUrl, contextWindow: 8192, maxTokens: 4096, reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const secondary: Model<Api> = { ...main, provider: selected.providerId, id: selected.modelId, baseUrl: secondaryUrl };
  const lookup = vi.spyOn(models, "getModel").mockImplementation((p, id) =>
    [main, secondary].find((model) => model.provider === p && model.id === id));
  const auth = vi.spyOn(models, "checkAuth").mockResolvedValue({ type: "api_key" });
  const send = spyAmbientCompletion(models).mockImplementation(async (m, _c, opts) => {
    await opts?.onPayload?.({}, m);
    return fauxAssistantMessage("ok");
  });
  const onUsage = vi.fn(), defaultModel = vi.fn(() => ({ provider: main.provider, modelId: main.id }));
  const service = new AmbientModelService({
    models, stateDir: useTempDir("kulo-ambient-"), redact: (t) => t, persistedConfig: async () => cfg,
    saveConfig: async (next) => { cfg = next; }, defaultModel, onUsage,
  });
  registerCleanup(() => service.close());
  return { service, send, auth, lookup, main, secondary, onUsage, defaultModel };
}

describe("background model selection, caps and health consent boundaries", () => {
  it("migrates the old automatic setting only, preserving explicit account and managed runtime selections", () => {
    const managed = { mode: "local-managed", engine: "omlx", modelId: "qwen", port: 18741, revision: 5 } as const;
    for (const previous of [selected, managed, { ...selected, mode: "auto" as const }]) {
      const state: AssistantDurableState = {
        revision: 1, enabled: false, mutedApps: [], assistantRevision: 1, situations: {}, items: [],
        backgroundModel: { ...previous },
      };
      ensureAssistantState(state);
      expect(state.backgroundModel).toEqual(previous.mode === "auto" ? { mode: "off", revision: previous.revision } : previous);
    }
  });

  it.each(["auto", "off"] as const)("disables %s for all background paths but keeps explicit foreground calls", async mode => {
    const { service, send, defaultModel, onUsage, main } = fixture({ ...selected, mode });
    expect(await service.status()).toEqual({ mode: "off", revision: selected.revision, running: false });
    expect(await service.willUseCloudModel()).toBe(false);
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject({ code: "assistant_model_disabled" });
    await expect(service.completeZeroToolMultimodalJson(media)).rejects.toMatchObject({ code: "assistant_model_disabled" });
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBeUndefined();
    expect(defaultModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await expect(service.completeZeroToolJson({ ...request, preferMainModel: true })).resolves.toBe("ok");
    await expect(service.completeZeroToolMultimodalJson({ ...media, preferMainModel: true })).resolves.toBe("ok");
    expect(send.mock.calls.map(([model]) => model)).toEqual([main, main]);
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("rejects a resolved model from a different account even when its model id matches", async () => {
    const { service, send, auth, lookup, secondary, main } = fixture(selected);
    lookup.mockReturnValue({ ...secondary, provider: main.provider });
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    expect(auth).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a disconnected or mismatched foreground account before starting a model call", async () => {
    const { service, send, lookup, main, secondary, auth } = fixture(selected);
    const input = { ...media, preferMainModel: true };
    lookup.mockReturnValueOnce({ ...main, provider: secondary.provider });
    await expect(service.completeZeroToolMultimodalJson(input)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    auth.mockResolvedValue(undefined);
    await expect(service.completeZeroToolMultimodalJson(input)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    expect(send).not.toHaveBeenCalled();
  });

  it("rechecks the primary selection and credentials before transmitting foreground content", async () => {
    const { service, send, main, secondary, defaultModel, auth } = fixture(selected);
    const input = { ...media, preferMainModel: true };
    const transmitted = vi.fn();
    const beforeSend = vi.fn();
    send.mockImplementation(async (model, _context, opts) => {
      beforeSend();
      await opts?.onPayload?.({}, model);
      transmitted();
      return fauxAssistantMessage("ok");
    });
    beforeSend.mockImplementationOnce(() => defaultModel.mockReturnValue({ provider: secondary.provider, modelId: main.id }));
    await expect(service.completeZeroToolMultimodalJson(input)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    defaultModel.mockReturnValue({ provider: main.provider, modelId: main.id });
    beforeSend.mockImplementationOnce(() => auth.mockResolvedValue(undefined));
    await expect(service.completeZeroToolMultimodalJson(input)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(transmitted).not.toHaveBeenCalled();
  });

  it("never switches accounts after a timeout, and reports only the selected model's actual usage", async () => {
    const { service, send, secondary, defaultModel, onUsage } = fixture(selected);
    send.mockRejectedValueOnce(new Error("timeout"));
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBeUndefined();
    expect(await service.status()).toMatchObject({ running: false, error: expect.stringContaining("请求失败") });
    const msg = fauxAssistantMessage("ok");
    send.mockResolvedValueOnce({ ...msg, usage: { ...msg.usage, input: 17, output: 6, cacheRead: 10, cacheWrite: 1, totalTokens: 34 } });
    await service.completeZeroToolJson(request);
    expect((await service.status()).running).toBe(true);
    await service.completeZeroToolMultimodalJson(media);
    expect(send.mock.calls.map(([model]) => model)).toEqual([secondary, secondary, secondary]);
    expect(defaultModel).not.toHaveBeenCalled();
    expect(onUsage.mock.calls).toEqual([
      [{ provider: secondary.provider, model: secondary.id, input: 17, output: 6, cacheRead: 10, cacheWrite: 1, totalTokens: 34 }],
      [{ provider: secondary.provider, model: secondary.id }],
    ]);
  });

  it("keeps unavailable and failed managed inference local, and records local cache reads once", async () => {
    let fail = false;
    const mock = await createMockHttpServer({
      "GET /v1/models": { data: [] },
      "POST /v1/chat/completions": () => fail ? { status: 503, body: {} } : {
        choices: [{ message: { content: "local" } }],
        usage: { prompt_tokens: 15, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens: 3, total_tokens: 18 },
      },
    });
    const { service, send, defaultModel, onUsage } = fixture({ mode: "local-managed", modelId: "qwen", engine: "omlx", port: mock.port, revision: 3 });
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    await service.start();
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBe("local");
    expect(onUsage).toHaveBeenCalledWith({ provider: "local-managed", model: "qwen", input: 11, cacheRead: 4, output: 3, totalTokens: 18 });
    fail = true;
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject({ code: "assistant_model_request_failed" });
    await expect(service.completeZeroToolMultimodalJson(media)).rejects.toMatchObject({ code: "assistant_model_request_failed" });
    expect(defaultModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("invalidates an in-flight selection if disabled while checking its credentials", async () => {
    const { service, auth, send } = fixture(selected);
    auth.mockImplementationOnce(async () => {
      await service.configure({ mode: "off" });
      return { type: "api_key" };
    });
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    ["cloud api", cloud, true],
    ["private lan", lan, false],
    ["loopback", local, false],
  ] as const)("allows user-selected %s provider directly without extra outbound consent", async (_label, url, isCloud) => {
    const { service, send, secondary } = fixture(selected, cloud, url);
    expect(await service.status()).toMatchObject({ mode: "kulo-provider", providerId: selected.providerId, modelId: selected.modelId, running: true });
    expect((await service.status()).error).toBeUndefined();
    expect(await service.willUseCloudModel(false)).toBe(isCloud);
    await expect(service.completeZeroToolJson(request)).resolves.toBe("ok");
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBe("ok");
    await expect(service.completeZeroToolVisionJson({ ...media, imageBase64: image.data, mimeType: image.mimeType })).resolves.toBe("ok");
    expect(send.mock.calls.map(([m]) => m)).toEqual([secondary, secondary, secondary]);
  });

  it("blocks cloud fallback when allowCloudFallback is false, while keeping local and LAN models runnable", async () => {
    for (const preferMainModel of [true, false]) {
      const { service, send } = fixture(selected, cloud, cloud);
      await expect(service.completeZeroToolJson({ ...request, preferMainModel, allowCloudFallback: false })).rejects.toMatchObject(denied);
      await expect(service.completeZeroToolMultimodalJson({ ...media, preferMainModel, allowCloudFallback: false })).rejects.toMatchObject(denied);
      expect(send).not.toHaveBeenCalled();
    }
    for (const url of [local, "http://localhost:11434", "https://[::1]:11434", lan]) {
      const { service } = fixture(selected, cloud, url);
      await expect(service.completeZeroToolJson({ ...request, allowCloudFallback: false })).resolves.toBe("ok");
      await expect(service.completeZeroToolMultimodalJson({ ...media, allowCloudFallback: false })).resolves.toBe("ok");
    }
  });

  it("never substitutes cloud vision for a text-only background model, and enforces Apple Health foreground consent", async () => {
    const { service, send, secondary } = fixture(selected, cloud, local);
    secondary.input = ["text"];
    for (const allowCloudFallback of [true, false]) {
      await expect(service.completeZeroToolMultimodalJson({ ...media, allowCloudFallback })).rejects.toMatchObject({ code: "assistant_vision_model_unavailable" });
    }
    expect(send).not.toHaveBeenCalled();

    const input = { ...media, preferMainModel: true, allowCloudFallback: true };
    let allowed = false;
    const health = { canUseCloud: () => allowed };
    await expect(service.completeZeroToolMultimodalJson(input, health)).rejects.toMatchObject(denied);
    allowed = true;
    send.mockImplementationOnce(async (m, _c, opts) => {
      allowed = false;
      await opts?.onPayload?.({}, m);
      return fauxAssistantMessage("ok");
    });
    await expect(service.completeZeroToolMultimodalJson(input, health)).rejects.toMatchObject(denied);
    allowed = true;
    await expect(service.completeZeroToolMultimodalJson(input, health)).resolves.toBe("ok");
  });

  it("keeps localOnly dedicated background calls restricted to local-managed and surfaces unavailable credentials", async () => {
    const { service, auth, send } = fixture(selected, cloud, cloud);
    await expect(service.completeDedicatedBackgroundJson({ ...request, localOnly: true })).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();

    auth.mockResolvedValue(undefined);
    expect(await service.status()).toMatchObject({ running: false, error: expect.stringContaining("已选潜意识模型不可用") });
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBeUndefined();
    await expect(service.completeZeroToolMultimodalJson(media)).rejects.toMatchObject({ code: "assistant_model_unavailable" });
    expect(send).not.toHaveBeenCalled();
  });
});
