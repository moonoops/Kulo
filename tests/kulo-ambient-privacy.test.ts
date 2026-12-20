import { createModels, fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import type { AssistantBackgroundModelPersisted } from "../packages/hub/src/assistant-state.js";

const request = { systemPrompt: "system", userContent: "private message" };
const image = { data: "cHJpdmF0ZQ==", mimeType: "image/jpeg" as const };
const media = { systemPrompt: "system", images: [image], userText: "private photo" };
const denied = { code: "ambient_cloud_fallback_disallowed" };
const cloud = "https://untouched.example/v1", local = "http://127.0.0.1:1234/v1";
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
  const send = vi.spyOn(models, "completeSimple").mockResolvedValue(fauxAssistantMessage("ok"));
  const service = new AmbientModelService({
    models, stateDir: "/nonexistent/ambient", redact: (t) => t, persistedConfig: async () => cfg,
    saveConfig: async (next) => { cfg = next; }, defaultModel: () => ({ provider: main.provider, modelId: main.id }),
  });
  return { service, send, auth, main, secondary };
}

describe("background model privacy", () => {
  it.each([
    { mode: "auto", revision: 1 }, selected, { mode: "local-managed", modelId: "offline", revision: 2 },
  ] as const)("blocks default, saved and failed local routes ($mode) without a source grant", async (cfg) => {
    const { service, send } = fixture(cfg);
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject(denied);
    await expect(service.completeZeroToolJson({ ...request, preferMainModel: true, allowCloudFallback: true })).rejects.toMatchObject(denied);
    await expect(service.completeZeroToolMultimodalJson({ ...media, allowCloudFallback: true })).rejects.toMatchObject(denied);
    await expect(service.completeZeroToolVisionJson({ ...media, imageBase64: image.data, mimeType: image.mimeType })).rejects.toMatchObject(denied);
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("blocks lost credentials and text-only background vision fallback to a cloud main model", async () => {
    const { service, auth, send, secondary } = fixture(selected, cloud, local);
    auth.mockResolvedValueOnce(undefined);
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject(denied);
    secondary.input = ["text"];
    await expect(service.completeZeroToolMultimodalJson(media)).rejects.toMatchObject(denied);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps an explicit foreground extraction separate and rechecks budget after queueing", async () => {
    const { service, send, main } = fixture(selected, cloud, local);
    const input = { ...media, preferMainModel: true, allowCloudFallback: true };
    let capped = false;
    const foreground = { canUseCloud: () => !capped };
    await expect(service.completeZeroToolMultimodalJson(input)).rejects.toMatchObject(denied);
    const pending = service.completeZeroToolMultimodalJson(input, foreground);
    capped = true;
    await expect(pending).rejects.toMatchObject(denied);
    capped = false;
    await expect(service.completeZeroToolMultimodalJson({ ...input, allowCloudFallback: false }, foreground)).rejects.toMatchObject(denied);
    await expect(service.completeZeroToolMultimodalJson(input, foreground)).resolves.toBe("ok");
    expect(send.mock.calls.map(([model]) => model)).toEqual([main]);
  });

  it("rechecks the destination and cancellation after resolving the model", async () => {
    const { service, send, auth, secondary } = fixture(selected, cloud, local);
    auth.mockImplementationOnce(async () => {
      secondary.baseUrl = cloud;
      return { type: "api_key" };
    });
    await expect(service.completeZeroToolJson(request)).rejects.toMatchObject(denied);
    secondary.baseUrl = local;
    const ctl = new AbortController();
    auth.mockImplementationOnce(async () => {
      ctl.abort(new Error("revoked"));
      return { type: "api_key" };
    });
    await expect(service.completeZeroToolJson({ ...request, signal: ctl.signal })).rejects.toThrow("revoked");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["http://192.168.1.2/v1", "http://gateway/v1", "https://localhost.example/v1", "http://0.0.0.0:8000", "", "file:///tmp/test"])(
    "does not treat a non-loopback or ambiguous endpoint as on-device (%s)", async (url) => {
      const { service, send } = fixture(undefined, url);
      await expect(service.completeZeroToolJson({ ...request, allowCloudFallback: false })).rejects.toMatchObject(denied);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(["http://localhost:11434", "https://[::1]:11434", local])("keeps on-device calls available (%s)", async (url) => {
    const { service, send } = fixture(selected, cloud, url);
    await expect(service.completeZeroToolJson(request)).resolves.toBe("ok");
    await expect(service.completeZeroToolMultimodalJson(media)).resolves.toBe("ok");
    await expect(service.completeDedicatedBackgroundJson(request)).resolves.toBe("ok");
    expect(send.mock.calls.map(([m]) => m.baseUrl)).toEqual([url, url, url]);
  });
});
