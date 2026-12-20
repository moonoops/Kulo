import { createModels, fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import type { AssistantBackgroundModelPersisted } from "../packages/hub/src/assistant-state.js";

const request = { systemPrompt: "system", userContent: "message" };
const image = { data: "cHJpdmF0ZQ==", mimeType: "image/jpeg" as const };
const media = { systemPrompt: "system", images: [image], userText: "photo" };
const denied = { code: "ambient_cloud_fallback_disallowed" };
const cloud = "https://api.deepseek.example/v1", lan = "http://192.168.1.20:11434/v1", local = "http://127.0.0.1:1234/v1";
const selected = { mode: "kulo-provider", providerId: "api-secondary", modelId: "secondary", revision: 7 } as const;

function fixture(cfg: AssistantBackgroundModelPersisted = { mode: "auto", revision: 1 }, mainUrl = cloud, secondaryUrl = cloud) {
  const models = createModels();
  const main: Model<Api> = {
    id: "main", name: "Main", provider: "api-main", api: "openai-completions", input: ["text", "image"],
    baseUrl: mainUrl, contextWindow: 8192, maxTokens: 4096, reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const secondary: Model<Api> = { ...main, provider: selected.providerId, id: selected.modelId, baseUrl: secondaryUrl };
  vi.spyOn(models, "getModel").mockImplementation((p, id) =>
    [main, secondary].find((model) => model.provider === p && model.id === id));
  const auth = vi.spyOn(models, "checkAuth").mockResolvedValue({ type: "api_key" });
  const send = vi.spyOn(models, "completeSimple").mockImplementation(async (m, _c, opts) => {
    await opts?.onPayload?.({}, m);
    return fauxAssistantMessage("ok");
  });
  const service = new AmbientModelService({
    models, stateDir: "/nonexistent/ambient", redact: (t) => t, persistedConfig: async () => cfg,
    saveConfig: async (next) => { cfg = next; }, defaultModel: () => ({ provider: main.provider, modelId: main.id }),
  });
  return { service, send, auth, main, secondary };
}

describe("background model selection, caps and health consent boundaries", () => {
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
    for (const cfg of [{ mode: "auto", revision: 1 }, selected] as const) {
      const { service, send } = fixture(cfg, cloud, cloud);
      await expect(service.completeZeroToolJson({ ...request, allowCloudFallback: false })).rejects.toMatchObject(denied);
      await expect(service.completeZeroToolMultimodalJson({ ...media, allowCloudFallback: false })).rejects.toMatchObject(denied);
      expect(send).not.toHaveBeenCalled();
    }
    for (const url of [local, "http://localhost:11434", "https://[::1]:11434", lan]) {
      const { service } = fixture(selected, cloud, url);
      await expect(service.completeZeroToolJson({ ...request, allowCloudFallback: false })).resolves.toBe("ok");
      await expect(service.completeZeroToolMultimodalJson({ ...media, allowCloudFallback: false })).resolves.toBe("ok");
    }
  });

  it("blocks text-only local fallback to cloud vision when allowCloudFallback is false, and enforces Apple Health foreground consent", async () => {
    const { service, send, secondary } = fixture(selected, cloud, local);
    secondary.input = ["text"];
    await expect(service.completeZeroToolMultimodalJson({ ...media, allowCloudFallback: false })).rejects.toMatchObject(denied);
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

    auth.mockResolvedValueOnce(undefined);
    expect(await service.status()).toMatchObject({ running: false, error: expect.stringContaining("已选后台模型不可用") });
    await expect(service.completeZeroToolJson({ ...request, allowCloudFallback: false })).rejects.toMatchObject(denied);
  });
});
