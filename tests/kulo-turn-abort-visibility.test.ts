import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseFactory,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { startKuloHubServer } from "@kulo/hub";
import { dispatchClientCommand } from "../packages/hub/src/http/client-commands.js";
import { buildMainBrainDeltaContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { selectOriginTurnControlInputs } from "../packages/hub/src/ticket-dispatch-plan.js";
import { TurnAbortedEntry, buildTurnAbortedEntryDraft } from "../packages/hub/src/turn-aborted.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

const cleanup: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) =>
    path.basename(String(file)) === ".env" ? false : exists(file),
  );
  for (const key of [
    "KULO_AUTH_TOKEN",
    "KULO_ENV_TOKENS",
    "KULO_MODEL",
    "KULO_DEFAULT_PROVIDER",
    "KULO_API_KEY",
    "OPENAI_API_KEY",
    "KULO_HINDSIGHT_API_KEY",
  ]) {
    vi.stubEnv(key, "");
  }
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function waitForRelease(promise: Promise<void>, signal?: AbortSignal) {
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

function orchestrator(context: TranscriptContext): boolean {
  return Boolean(
    context.tools?.some((tool) => tool.name === "kulo_dispatch") ||
      context.messages.some(
        (message) =>
          message.role === "system" &&
          "toolsAdded" in message &&
          Array.isArray(message.toolsAdded) &&
          message.toolsAdded.some((tool) => tool.name === "kulo_dispatch"),
      ),
  );
}

async function fixture(response: FauxResponseFactory) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-turn-abort-"));
  cleanup.push(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const provider = fauxProvider({
    provider: "openai",
    models: [{ id: "abort-model", input: ["text", "image"] }],
  });
  provider.setResponses(Array.from({ length: 30 }, () => response));
  const models = createModels();
  models.setProvider(provider.provider);
  const hub = await openTestHub({
    models,
    config: {
      authToken: HUB_TEST_ADMIN_TOKEN,
      stateDir,
      identityDir: path.join(stateDir, "identity"),
      enableLocalEnv: false,
      workerEnvIds: [],
      watchdogMinutes: 0,
      memory: { enabled: false },
      model: {
        defaultProvider: "openai",
        defaultModel: "abort-model",
        thinkingLevel: "off",
        apiKey: "",
        baseUrl: "http://127.0.0.1:9/v1",
      },
    },
  });
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await server.close();
      await hub.close();
    }
  };
  cleanup.push(close);
  return { hub, server, stateDir, close };
}

describe("foreground turn abort visibility and context boundary", () => {
  it("records a single TurnAbortedEntry on empty abort, exposes system_note + model context, separates device inputs, and still allows retry", async () => {
    const firstTurn = gate();
    const firstEntered = gate();
    const contexts: TranscriptContext[] = [];
    let routerCalls = 0;

    const f = await fixture(async (context, options) => {
      if (!orchestrator(context)) return fauxAssistantMessage("标题");
      routerCalls += 1;
      contexts.push(context);
      if (routerCalls === 1) {
        firstEntered.release();
        await waitForRelease(firstTurn.promise, options?.signal);
        return fauxAssistantMessage("", { stopReason: "aborted" });
      }
      return fauxAssistantMessage("已看到上一轮被 Apple Watch 停止。");
    });

    await f.hub.sendUserMessage("查询一下今天的天气。", {
      requestId: "watch-voice-1",
      source: { deviceId: "device-watch-1", name: "Apple Watch", kind: "watchos" },
    });
    await firstEntered.promise;

    await f.hub.abortForegroundTurn("root", BACKGROUND_CONTEXT, undefined, undefined, {
      deviceId: "device-watch-1",
      name: "Apple Watch",
      kind: "watchos",
    });
    // Second duplicate abort when already idle must be a complete no-op (no duplicate system_note).
    await f.hub.abortForegroundTurn("root", BACKGROUND_CONTEXT, undefined, undefined, {
      deviceId: "device-watch-1",
      name: "Apple Watch",
      kind: "watchos",
    });

    const viewAfterAbort = await f.hub.getTopicView("root", BACKGROUND_CONTEXT);
    expect(viewAfterAbort.live.busy).toBe(false);
    const notesAfterAbort = viewAfterAbort.messages.filter((m) => m.role === "system_note");
    expect(notesAfterAbort).toHaveLength(1);
    expect(notesAfterAbort[0]?.text).toBe("已停止回复 · Apple Watch");

    // Verify retryTurn right after abort still selects the original input and answers it!
    const entriesAfterAbort = (await f.hub.rootConversation.context(BACKGROUND_CONTEXT)).entries;
    const retryInputs = selectOriginTurnControlInputs(entriesAfterAbort);
    expect(retryInputs).toHaveLength(1);
    expect(KuloUserEntry.is(retryInputs[0]!)).toBe(true);

    // Now send a follow-up from a different device (Macbook) — just like the real incident.
    await f.hub.sendUserMessage("为什么刚刚这条语音你没处理？", {
      requestId: "mac-followup-1",
      source: { deviceId: "device-mac-1", name: "Macbook", kind: "computer" },
    });
    await vi.waitFor(
      async () => {
        const view = await f.hub.getTopicView("root", BACKGROUND_CONTEXT);
        expect(view.live.busy).toBe(false);
        expect(view.messages.some((m) => m.text.includes("Apple Watch 停止"))).toBe(true);
      },
      { timeout: 6000, interval: 20 },
    );

    // Model context for the follow-up turn explicitly includes [KULO_TURN_ABORTED] with source Apple Watch.
    const followupModelText = JSON.stringify(contexts[1]?.messages ?? []);
    expect(followupModelText).toContain("[KULO_TURN_ABORTED]");
    expect(followupModelText).toContain("Apple Watch");

    // Origin turn control input scan stops at TurnAbortedEntry so the aborted Watch message never triggers device ambiguity with Macbook.
    const entriesBeforeReply = (await f.hub.rootConversation.context(BACKGROUND_CONTEXT)).entries.filter(
      (entry) => entry.kind !== "pi.assistant",
    );
    const macTurnInputs = selectOriginTurnControlInputs(entriesBeforeReply);
    expect(macTurnInputs).toHaveLength(1);
    expect((macTurnInputs[0]?.data as { requestId?: string })?.requestId).toBe("mac-followup-1");
  });

  it("allows explicit chat.retry immediately after TurnAbortedEntry and does not append an abort note after natural completion", async () => {
    const firstTurn = gate();
    const firstEntered = gate();
    let routerCalls = 0;

    const f = await fixture(async (context, options) => {
      if (!orchestrator(context)) return fauxAssistantMessage("标题");
      routerCalls += 1;
      if (routerCalls === 1) {
        firstEntered.release();
        await waitForRelease(firstTurn.promise, options?.signal);
        return fauxAssistantMessage("", { stopReason: "aborted" });
      }
      return fauxAssistantMessage("重试后的天气结果：晴 22°C");
    });

    await f.hub.sendUserMessage("查天气", { requestId: "retry-origin" });
    await firstEntered.promise;
    await f.hub.abortForegroundTurn("root", BACKGROUND_CONTEXT);

    const retried = await f.hub.retryTurn("root", "retry-after-abort", BACKGROUND_CONTEXT);
    expect(retried).toEqual({ retried: true });

    await vi.waitFor(
      async () => {
        const view = await f.hub.getTopicView("root", BACKGROUND_CONTEXT);
        expect(view.live.busy).toBe(false);
        expect(view.messages.some((m) => m.text.includes("重试后的天气结果"))).toBe(true);
      },
      { timeout: 6000, interval: 20 },
    );

    // Late abort after natural completion must not add another system_note.
    await f.hub.abortForegroundTurn("root", BACKGROUND_CONTEXT);
    const finalView = await f.hub.getTopicView("root", BACKGROUND_CONTEXT);
    expect(finalView.messages.filter((m) => m.role === "system_note")).toHaveLength(1);
  });

  it("resolves verified companion Watch originDeviceId on chat.abort and ignores spoofed origins", async () => {
    const deliverClientMessage = vi.fn(async () => ({ topicId: "root" }));
    const hub = {
      isHandoverBarrierActive: false,
      hasSubmittedRequest: vi.fn(async () => false),
      deliverClientMessage,
    };
    const devices = {
      isLocalPrincipal: () => false,
      isActivePairedPrincipal: (id: string) => id === "device-phone" || id === "device-watch",
      mobileIdentity: (id: string) =>
        id === "device-watch"
          ? { platform: "watchos" as const, companionDeviceId: "device-phone" }
          : id === "device-other-watch"
            ? { platform: "watchos" as const, companionDeviceId: "device-other-phone" }
            : { platform: "ios" as const },
      chatMessageSource: (id: string) =>
        id === "device-watch"
          ? { deviceId: id, name: "Apple Watch", kind: "watchos" as const }
          : id === "device-phone"
            ? { deviceId: id, name: "iPhone", kind: "ios" as const }
            : undefined,
    };
    const session = {
      principalId: "device-phone",
      sourceDeviceKnown: true,
      selectedTopic: "root",
      selectTopic: vi.fn(),
      syncState: vi.fn(),
      onPresence: vi.fn(),
    };

    await dispatchClientCommand(hub, devices, session, {
      type: "chat.abort",
      topicId: "root",
      requestId: "abort-from-watch",
      originDeviceId: "device-watch",
    });
    expect(deliverClientMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "chat.abort", originDeviceId: "device-watch" }),
      "device-phone",
      BACKGROUND_CONTEXT,
      { deviceId: "device-watch", name: "Apple Watch", kind: "watchos" },
    );

    // Spoofed origin belonging to a different companion phone falls back to the authenticated iPhone principal.
    await dispatchClientCommand(hub, devices, session, {
      type: "chat.abort",
      topicId: "root",
      requestId: "abort-spoofed",
      originDeviceId: "device-other-watch",
    });
    expect(deliverClientMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "chat.abort", originDeviceId: "device-other-watch" }),
      "device-phone",
      BACKGROUND_CONTEXT,
      { deviceId: "device-phone", name: "iPhone", kind: "ios" },
    );
  });

  it("includes TurnAbortedEntry in ACP main-brain delta replay context", () => {
    const abortEntry = {
      id: 2,
      conversationId: 1,
      ...buildTurnAbortedEntryDraft({
        abortedAt: 1796365516903,
        abortedTaskId: 10312,
        source: { deviceId: "device-watch", name: "Apple Watch", kind: "watchos" },
      }),
    };
    expect(TurnAbortedEntry.is(abortEntry as never)).toBe(true);
    const delta = buildMainBrainDeltaContext({
      orderedEntries: [abortEntry as never],
      excludeEntryIds: new Set(),
      queuedInputEntryIds: new Set(),
      resetSession: false,
      envs: [],
      redact: (text) => text,
    });
    expect(delta.deltaPrefix).toContain("[KULO_TURN_ABORTED]");
    expect(delta.deltaPrefix).toContain("Apple Watch");
  });
});
