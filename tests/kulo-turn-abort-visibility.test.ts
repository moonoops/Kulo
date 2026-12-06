import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { dispatchClientCommand } from "../packages/hub/src/http/client-commands.js";
import { buildMainBrainDeltaContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { selectOriginTurnControlInputs } from "../packages/hub/src/ticket-dispatch-plan.js";
import { TurnAbortedEntry, buildTurnAbortedEntryDraft } from "../packages/hub/src/turn-aborted.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { createHubFixture, type ScriptedFn } from "./helpers/hub-harness.js";
import { stubEnv, waitFor } from "./helpers/temp-env.js";

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
  stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function waitGate(promise: Promise<void>, signal?: AbortSignal) {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      signal?.removeEventListener("abort", done);
      resolve();
    };
    signal?.addEventListener("abort", done, { once: true });
    void promise.then(done);
  });
}

const openAbortHub = (orchestrator: ScriptedFn) =>
  createHubFixture({
    prefix: "kulo-abort-", enableLocalEnv: false, http: true,
    scripted: { provider: "openai", models: [{ id: "abort-m", input: ["text", "image"] }], orchestrator, ambient: "t" },
    config: { workerEnvIds: [], model: { defaultProvider: "openai", defaultModel: "abort-m", thinkingLevel: "off", apiKey: "", baseUrl: "http://127.0.0.1:9/v1" } },
  });

const waitText = (f: Awaited<ReturnType<typeof openAbortHub>>, needle: string) =>
  waitFor(async () => {
    const v = await f.hub.getTopicView("root", ctx);
    return !v.live.busy && v.messages.some((m) => m.text.includes(needle)) ? v : undefined;
  }, 6_000);

describe("foreground turn abort visibility and context boundary", () => {
  it("records one TurnAbortedEntry on empty abort, exposes system_note/context, separates devices, and allows retry", async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const ctxs: TranscriptContext[] = [];
    const f = await openAbortHub(async (c, call) => {
      ctxs.push(c);
      if (call.index === 0) {
        entered.resolve();
        await waitGate(gate.promise, call.options?.signal);
        return fauxAssistantMessage("", { stopReason: "aborted" });
      }
      return fauxAssistantMessage("saw Apple Watch abort");
    });

    const watch = { deviceId: "dev-w1", name: "Apple Watch", kind: "watchos" as const };
    await f.hub.sendUserMessage("weather?", { requestId: "w-1", source: watch });
    await entered.promise;
    await f.hub.abortForegroundTurn("root", ctx, undefined, undefined, watch);
    await f.hub.abortForegroundTurn("root", ctx, undefined, undefined, watch);

    const view = await f.hub.getTopicView("root", ctx);
    expect([view.live.busy, view.messages.filter((m) => m.role === "system_note").map((n) => n.text)]).toEqual([false, ["已停止回复 · Apple Watch"]]);

    const retryIns = selectOriginTurnControlInputs((await f.hub.rootConversation.context(ctx)).entries);
    expect([retryIns.length, KuloUserEntry.is(retryIns[0]!)]).toEqual([1, true]);

    await f.hub.sendUserMessage("why?", { requestId: "mac-1", source: { deviceId: "dev-m1", name: "Macbook", kind: "computer" } });
    await waitText(f, "Apple Watch abort");

    const modelTxt = JSON.stringify(ctxs[1]?.messages ?? []);
    expect([modelTxt.includes("[KULO_TURN_ABORTED]"), modelTxt.includes("Apple Watch")]).toEqual([true, true]);

    const macIns = selectOriginTurnControlInputs((await f.hub.rootConversation.context(ctx)).entries.filter((e) => e.kind !== "pi.assistant"));
    expect([macIns.length, (macIns[0]?.data as { requestId?: string })?.requestId]).toEqual([1, "mac-1"]);
  });

  it("allows explicit chat.retry after TurnAbortedEntry and skips note after natural completion", async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const f = await openAbortHub(async (_c, call) => {
      if (call.index === 0) {
        entered.resolve();
        await waitGate(gate.promise, call.options?.signal);
        return fauxAssistantMessage("", { stopReason: "aborted" });
      }
      return fauxAssistantMessage("sunny 22C");
    });

    await f.hub.sendUserMessage("weather", { requestId: "r-orig" });
    await entered.promise;
    await f.hub.abortForegroundTurn("root", ctx);

    expect(await f.hub.retryTurn("root", "r-after", ctx)).toEqual({ retried: true });
    await waitText(f, "sunny 22C");
    await f.hub.abortForegroundTurn("root", ctx);
    expect((await f.hub.getTopicView("root", ctx)).messages.filter((m) => m.role === "system_note")).toHaveLength(1);
  });

  it("verifies companion Watch originDeviceId on chat.abort, rejects spoofs, and replays in ACP delta", async () => {
    const deliverClientMessage = vi.fn(async () => ({ topicId: "root" }));
    const hub = { isHandoverBarrierActive: false, hasSubmittedRequest: vi.fn(async () => false), deliverClientMessage };
    const devices = {
      isLocalPrincipal: () => false,
      isActivePairedPrincipal: (id: string) => id === "dev-phone" || id === "dev-watch",
      mobileIdentity: (id: string) =>
        id === "dev-watch" ? { platform: "watchos" as const, companionDeviceId: "dev-phone" }
        : id === "dev-other-w" ? { platform: "watchos" as const, companionDeviceId: "dev-other-p" }
        : { platform: "ios" as const },
      chatMessageSource: (id: string) =>
        id === "dev-watch" ? { deviceId: id, name: "Apple Watch", kind: "watchos" as const }
        : id === "dev-phone" ? { deviceId: id, name: "iPhone", kind: "ios" as const }
        : undefined,
    };
    const sess = { principalId: "dev-phone", sourceDeviceKnown: true, selectedTopic: "root", selectTopic: vi.fn(), syncState: vi.fn(), onPresence: vi.fn() };

    await dispatchClientCommand(hub, devices, sess, { type: "chat.abort", topicId: "root", requestId: "ab-w", originDeviceId: "dev-watch" });
    expect(deliverClientMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "chat.abort", originDeviceId: "dev-watch" }),
      "dev-phone", ctx, { deviceId: "dev-watch", name: "Apple Watch", kind: "watchos" },
    );
    await dispatchClientCommand(hub, devices, sess, { type: "chat.abort", topicId: "root", requestId: "ab-s", originDeviceId: "dev-other-w" });
    expect(deliverClientMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "chat.abort", originDeviceId: "dev-other-w" }),
      "dev-phone", ctx, { deviceId: "dev-phone", name: "iPhone", kind: "ios" },
    );

    const abEntry = {
      id: 2, conversationId: 1,
      ...buildTurnAbortedEntryDraft({ abortedAt: 1796365516903, abortedTaskId: 10312, source: { deviceId: "dev-watch", name: "Apple Watch", kind: "watchos" } }),
    };
    expect(TurnAbortedEntry.is(abEntry as never)).toBe(true);
    const delta = buildMainBrainDeltaContext({
      orderedEntries: [abEntry as never], excludeEntryIds: new Set(), queuedInputEntryIds: new Set(), resetSession: false, envs: [], redact: (t) => t,
    });
    expect([delta.deltaPrefix.includes("[KULO_TURN_ABORTED]"), delta.deltaPrefix.includes("Apple Watch")]).toEqual([true, true]);
  });
});
