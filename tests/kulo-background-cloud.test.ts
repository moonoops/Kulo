import { createModels, fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import { AssistantSorter } from "../packages/hub/src/assistant-engine.js";
import type { StoredAssistantEvent } from "../packages/hub/src/assistant-ledger.js";
import { SORTER_SYSTEM_PROMPT, type AssistantDurableState } from "../packages/hub/src/assistant-state.js";
import { sorterEventText } from "../packages/hub/src/background-cloud-access.js";
import { modelFetch } from "../packages/hub/src/http-transport.js";
import { makeAssistantEvent } from "./helpers/domain-fixtures.js";

vi.mock("../packages/hub/src/http-transport.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../packages/hub/src/http-transport.js")>(),
  modelFetch: vi.fn(async () => new Response("ok")),
}));

const blocked = { code: "ambient_cloud_fallback_disallowed" };
const sorted = JSON.stringify({ digest: "sorted", disposition: "archive", category: "mail" });
const createEvent = (over: Partial<StoredAssistantEvent> = {}) => makeAssistantEvent({
  appId: "com.apple.mail", appLabel: "Mail", receivedAt: Date.now() + 1, ...over,
});
const source = "macos-notifications";
const selected = { mode: "kulo-provider", providerId: "api-other", modelId: "mini" } as const;

function fixture() {
  const doc: AssistantDurableState = {
    enabled: true, revision: 1, assistantRevision: 1, items: [], mutedApps: [], situations: {},
    backgroundModel: { ...selected, revision: 5 },
    homeAssistant: { enabled: true }, lark: { enabled: true, selectedProfiles: ["work", "other"] },
  };
  const models = createModels();
  const model: Model<Api> = {
    id: selected.modelId, name: "Mini", provider: selected.providerId, api: "openai-completions", input: ["text", "image"],
    baseUrl: "https://unreachable.invalid/v1", contextWindow: 8192, maxTokens: 4096, reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const main = { ...model, provider: "api-main", id: "chat" };
  vi.spyOn(models, "getModel").mockImplementation((provider, id) =>
    [model, main].find((m) => m.provider === provider && m.id === id));
  const auth = vi.spyOn(models, "checkAuth").mockResolvedValue({ type: "api_key" });
  const transmitted = vi.fn();
  const send = vi.spyOn(models, "completeSimple").mockImplementation(async (m, prompt, opts) => {
    await opts?.onPayload?.({}, m);
    transmitted(m, prompt);
    return fauxAssistantMessage(sorted);
  });
  const cloud = {
    snapshot: async () => structuredClone(doc),
    commit: async <T>(fn: (state: AssistantDurableState) => T) => fn(doc),
    capped: vi.fn(() => false),
  };
  const service = new AmbientModelService({
    models, cloud, stateDir: "/nonexistent/ambient", redact: (t) => t, persistedConfig: async () => structuredClone(doc.backgroundModel),
    saveConfig: async (next) => { doc.backgroundModel = next; }, defaultModel: () => ({ provider: main.provider, modelId: main.id }),
  });
  const grant = async (params: Record<string, unknown> = {}) => {
    const status = await service.status();
    return service.configureCloudAccess({
      action: "authorize_cloud", targetId: status.cloud?.target?.id, confirmed: true,
      sources: [source], dailyLimit: 4, expectedRevision: status.revision, ...params,
    });
  };
  const revoke = () => service.configureCloudAccess({ action: "revoke_cloud", expectedRevision: doc.backgroundModel.revision });
  const capture = async (events = [createEvent()]) => {
    const permit = await service.captureEventAccess(events[0]!);
    const input = { systemPrompt: SORTER_SYSTEM_PROMPT, userContent: sorterEventText(events) };
    return (extra: Partial<typeof input> = {}) =>
      service.completeZeroToolJson({ ...input, ...extra }, permit ? { permit, events } : undefined);
  };
  return { service, grant, revoke, doc, cloud, auth, model, send, transmitted, capture };
}

describe("background cloud consent", () => {
  it.each([
    { sources: [] }, { sources: ["unknown"] }, { sources: ["lark:personal"] }, { sources: [source, source] },
    { dailyLimit: 0 }, { dailyLimit: Infinity }, { dailyLimit: 1.1 }, { dailyLimit: 1001 }, { dailyLimit: undefined },
    { confirmed: false }, { targetId: "another" }, { expectedRevision: 4 }, { expectedRevision: undefined },
  ])("requires explicit, current and bounded approval %j", async (params) => {
    const { service, grant, capture, auth, send } = fixture();
    await expect(grant(params)).rejects.toThrow();
    expect((await service.status()).cloud?.grant).toBeUndefined();
    await expect((await capture())()).rejects.toMatchObject(blocked);
    expect(auth).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("sends only approved fresh text through the selected model, even when default chat uses the same endpoint", async () => {
    const { service, grant, capture, model, send, transmitted, doc } = fixture();
    const before = await capture();
    expect((await grant()).cloud).toMatchObject({ grant: { active: true, sources: [source], dailyLimit: 4 }, usedToday: 0 });
    await expect(before()).rejects.toMatchObject(blocked);
    const stale = createEvent({ receivedAt: doc.backgroundModel.cloudGrant!.grantedAt - 1 });
    await expect((await capture([stale]))()).rejects.toMatchObject(blocked);
    const event = createEvent(), request = await capture([event]);
    await expect(request({ userContent: sorterEventText([event]) + " extra history" })).rejects.toMatchObject(blocked);
    await expect(request({ systemPrompt: "coordinator" })).rejects.toMatchObject(blocked);
    await expect(request()).resolves.toBe(sorted);
    expect(send.mock.calls[0]?.[2]).toMatchObject({ maxRetries: 0, disableNativeTools: true });
    expect(transmitted.mock.calls.map(([m]) => m)).toEqual([model]);
    const chat = { systemPrompt: "system", userContent: "chat", preferMainModel: true, allowCloudFallback: true };
    await expect(service.completeZeroToolJson(chat)).rejects.toMatchObject(blocked);
    await expect(service.completeDedicatedBackgroundJson(chat)).resolves.toBeUndefined();
    await expect(service.completeZeroToolVisionJson({ systemPrompt: "image", userText: "private", imageBase64: "YWJj", mimeType: "image/jpeg" })).rejects.toMatchObject(blocked);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await service.status()).cloud?.usedToday).toBe(1);
  });

  it("rejects mixed or sensitive batches, including unrelated accounts and camera-derived text", async () => {
    const { grant, capture, transmitted } = fixture();
    await grant({ sources: [source, "lark:work", "home-assistant"] });
    const mac = createEvent();
    const lark = createEvent({ appId: "lark:work", driverId: "lark-cli", streamId: "x:local:lark:work" });
    const home = createEvent({ appId: "home-assistant", driverId: "home-assistant", streamId: "x:local:home-assistant" });
    for (const events of [
      [mac, lark], [mac, { ...mac, envId: "other" }], [mac, { ...mac, driverId: "lark-cli" }],
      [{ ...lark, appId: "lark:other", streamId: "x:local:lark:other" }], [{ ...lark, driverId: source }],
      [{ ...mac, appId: "com.electron.lark" }], [{ ...mac, appId: "apple-health" }], [{ ...mac, body: "验证码 123456" }],
      [{ ...home, snapshotRef: "photo" }], [{ ...home, threadHint: "ha:doorway:front" }],
      [{ ...mac, messageMeta: { backfill: true } }], [{ ...mac, messageMeta: { deleted: true } }],
    ]) await expect((await capture(events))()).rejects.toMatchObject(blocked);
    expect(transmitted).not.toHaveBeenCalled();
    for (const ev of [lark, home]) await expect((await capture([ev]))()).resolves.toBe(sorted);
  });

  it("survives concurrent admission, failures, model changes and regrant without resetting spend", async () => {
    const { grant, revoke, capture, doc, service, send } = fixture();
    await grant({ dailyLimit: 1 });
    const a = await capture(), b = await capture();
    send.mockRejectedValueOnce(new Error("provider down"));
    await Promise.allSettled([a(), b()]);
    expect(send).toHaveBeenCalledTimes(1);
    await revoke();
    await service.configureAutoOrProvider(selected);
    expect((await service.status()).cloud?.grant).toBeUndefined();
    expect((await grant({ dailyLimit: 1 })).cloud).toMatchObject({ usedToday: 1, grant: { active: false } });
    await expect((await capture())()).rejects.toMatchObject(blocked);
    expect(send).toHaveBeenCalledTimes(1);
    doc.backgroundCloudUsage!.day = "2001-01-01";
    await expect((await capture())()).resolves.toBe(sorted);
  });

  it("checks the grant when events enter and leave the actual sorter queue", async () => {
    const { service, grant, revoke, send, cloud } = fixture();
    const recordDigest = vi.fn(async (d) => d);
    const sorter = new AssistantSorter({
      ambientModel: service, ledger: { recordDigest } as never, onNotifyBrain: vi.fn(),
      redact: (t) => t, coalesceWindowMs: 30_000,
    });
    sorter.enqueue([createEvent()]);
    await grant();
    await sorter.flushAll();
    sorter.enqueue([createEvent()]);
    await revoke();
    await grant();
    await sorter.flushAll();
    sorter.enqueue([createEvent()]);
    cloud.capped.mockReturnValue(true);
    await sorter.flushAll();
    expect(send).not.toHaveBeenCalled();
    cloud.capped.mockReturnValue(false);
    sorter.enqueue([createEvent()]);
    await sorter.flushAll();
    expect(send).toHaveBeenCalledTimes(1);
    expect(recordDigest).toHaveBeenCalledTimes(1);
    await sorter.close();
  });

  it.each(["revoke", "budget", "muted", "disabled", "url", "no-auth", "invalid-version"])("blocks %s before dispatch", async (cause) => {
    const { grant, revoke, auth, doc, model, capture, send, cloud } = fixture();
    await grant();
    const request = await capture();
    auth.mockImplementationOnce(async () => {
      switch (cause) {
        case "revoke": await revoke(); break;
        case "budget": cloud.capped.mockReturnValue(true); break;
        case "muted": doc.mutedApps = ["com.apple.mail"]; break;
        case "disabled": doc.enabled = false; break;
        case "url": model.baseUrl += "/new"; break;
        case "no-auth": return undefined;
        case "invalid-version": doc.backgroundModel.cloudGrant!.revision--; break;
      }
      return { type: "api_key" };
    });
    await expect(request()).rejects.toMatchObject(blocked);
    expect(send).not.toHaveBeenCalled();
    expect(doc.backgroundCloudUsage).toBeUndefined();
  });

  it("rechecks after SDK credential resolution and rejects a redirected request", async () => {
    const { grant, revoke, capture, send, model, transmitted } = fixture();
    await grant();
    send.mockImplementationOnce(async (m, _c, opts) => {
      await opts?.onPayload?.({}, { ...m, baseUrl: model.baseUrl + "/different-path" });
      transmitted();
      return fauxAssistantMessage(sorted);
    }).mockImplementationOnce(async (m, _c, opts) => {
      await revoke();
      await opts?.onPayload?.({}, m);
      transmitted();
      return fauxAssistantMessage(sorted);
    });
    await expect((await capture())()).rejects.toMatchObject(blocked);
    await expect((await capture())()).rejects.toMatchObject(blocked);
    expect(transmitted).not.toHaveBeenCalled();
  });

  it("pins the HTTP destination and budget through the final send, including internal retries", async () => {
    const { grant, revoke, capture, send, model } = fixture();
    await grant();
    const destination = new URL(model.baseUrl + "/chat/completions");
    send.mockImplementation(async (m, _c, opts) => {
      await opts?.onPayload?.({}, m);
      await opts!.fetch!(destination);
      return fauxAssistantMessage(sorted);
    });
    await expect((await capture())()).resolves.toBe(sorted);
    const guarded = send.mock.calls[0]![2]!.fetch!;
    await expect(guarded(destination)).rejects.toThrow("ambient_cloud_fallback_disallowed");
    for (const wrong of ["https://other.invalid/v1/completions", model.baseUrl + "bad/completions"]) {
      send.mockImplementationOnce(async (_m, _c, opts) => {
        await opts!.fetch!(wrong);
        return fauxAssistantMessage(sorted);
      });
      await expect((await capture())()).rejects.toThrow("ambient_cloud_fallback_disallowed");
    }
    send.mockImplementationOnce(async (m, _c, opts) => {
      await opts?.onPayload?.({}, m);
      await revoke();
      await opts!.fetch!(destination);
      return fauxAssistantMessage(sorted);
    });
    await expect((await capture())()).rejects.toMatchObject(blocked);
    expect(modelFetch).toHaveBeenCalledTimes(1);
  });
});
