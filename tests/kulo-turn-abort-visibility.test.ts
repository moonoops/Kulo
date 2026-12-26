import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { dispatchClientCommand } from "../packages/hub/src/http/client-commands.js";
import { buildMainBrainDeltaContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { selectOriginTurnControlInputs } from "../packages/hub/src/ticket-dispatch.js";
import { TurnAbortedEntry, buildTurnAbortedEntryDraft } from "../packages/hub/src/turn-aborted.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { createHubFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { createGate, stubEnv } from "./helpers/temp-env.js";

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const ok = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(true);
};
const WATCH = { deviceId: "dev-watch", name: "Apple Watch", kind: "watchos" as const };
const waitAbort = (sig?: AbortSignal) =>
  (sig?.aborted ? Promise.resolve() : new Promise<void>((r) => sig?.addEventListener("abort", () => r(), { once: true })));

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "",
  });
});
afterEach(() => vi.restoreAllMocks());

async function openAbort(reply: string) {
  const entered = createGate();
  const ctxs: TranscriptContext[] = [];
  const { hub } = await createHubFixture({
    prefix: "k-ab-", enableLocalEnv: false, ambient: "t", config: { workerEnvIds: [] },
    orchestrator: async (c, call) => {
      ctxs.push(c);
      if (call.index > 0) return reply;
      entered.resolve();
      await waitAbort(call.options?.signal);
      return fauxAssistantMessage("", { stopReason: "aborted" });
    },
  });
  const waitText = (s: string) => waitForTopicSettled(hub, "root", (v) => v.messages.some((m) => m.text.includes(s)), 6_000);
  const notes = async () => (await hub.getTopicView("root", ctx)).messages.filter((m) => m.role === "system_note");
  return { hub, ctxs, entered, waitText, notes };
}

describe("turn abort visibility & boundary", () => {
  it("records one TurnAbortedEntry, exposes note/context, separates devices", async () => {
    const { hub, ctxs, entered, waitText, notes } = await openAbort("saw Apple Watch abort");
    await hub.sendUserMessage("weather?", { requestId: "w-1", source: WATCH });
    await entered.promise;
    const running = (await hub.getTopicView()).runCursor;
    expect(running).toMatchObject({ runId: expect.any(String), runSeq: expect.any(Number), phase: "running" });
    await hub.abortForegroundTurn("root", ctx, undefined, undefined, WATCH);
    await hub.abortForegroundTurn("root", ctx, undefined, undefined, WATCH);
    const aborted = (await hub.getTopicView()).runCursor;
    expect(aborted).toMatchObject({ runId: running!.runId, phase: "aborted" });
    expect(aborted!.runSeq).toBeGreaterThan(running!.runSeq);
    eq((await hub.getTopicView("root", ctx)).live.busy, false);
    eq((await notes()).map((n) => n.text), ["已停止回复 · Apple Watch"]);

    const rIns = selectOriginTurnControlInputs((await hub.rootConversation.context(ctx)).entries);
    eq(rIns.length, 1);
    ok(KuloUserEntry.is(rIns[0]!));

    const mac = { deviceId: "dev-m1", name: "Macbook", kind: "computer" as const };
    await hub.sendUserMessage("why?", { requestId: "mac-1", source: mac });
    await waitText("Apple Watch abort");
    const completed = (await hub.getTopicView()).runCursor;
    expect(completed?.phase).toBe("completed");
    expect(completed?.runId).not.toBe(running?.runId);
    const mTxt = JSON.stringify(ctxs[1]?.messages ?? []);
    ok(mTxt.includes("[KULO_TURN_ABORTED]"), mTxt.includes("Apple Watch"));

    const nonA = (await hub.rootConversation.context(ctx)).entries.filter((e) => e.kind !== "pi.assistant");
    const mIns = selectOriginTurnControlInputs(nonA);
    eq([mIns.length, (mIns[0]?.data as { requestId?: string })?.requestId], [1, "mac-1"]);
  });

  it("allows retry after TurnAbortedEntry and skips note after completion", async () => {
    const { hub, entered, waitText, notes } = await openAbort("sunny 22C");
    await hub.sendUserMessage("weather", { requestId: "r-orig" });
    await entered.promise;
    await hub.abortForegroundTurn("root", ctx);
    eq(await hub.retryTurn("root", "r-after", ctx), { retried: true });
    await waitText("sunny 22C");
    await hub.abortForegroundTurn("root", ctx);
    expect(await notes()).toHaveLength(1);
  });

  it("verifies Watch originDeviceId, rejects spoofs, replays ACP delta", async () => {
    const deliver = vi.fn(async () => ({ topicId: "root" }));
    const hub = { isHandoverBarrierActive: false, hasSubmittedRequest: vi.fn(async () => false), deliverClientMessage: deliver };
    const pSrc = { deviceId: "dev-phone", name: "iPhone", kind: "ios" as const };
    const devs = {
      isLocalPrincipal: () => false,
      isActivePairedPrincipal: (id: string) => id === "dev-phone" || id === "dev-watch",
      mobileIdentity: (id: string) => (
        id === "dev-watch" ? { platform: "watchos" as const, companionDeviceId: "dev-phone" }
          : id === "dev-other-w" ? { platform: "watchos" as const, companionDeviceId: "dev-other-p" }
            : { platform: "ios" as const }
      ),
      chatMessageSource: (id: string) => (id === "dev-watch" ? WATCH : id === "dev-phone" ? pSrc : undefined),
    };
    const sess = { principalId: "dev-phone", sourceDeviceKnown: true, selectedTopic: "root", selectTopic: vi.fn(), syncState: vi.fn(), onPresence: vi.fn() };
    const abort = { type: "chat.abort" as const, topicId: "root", requestId: "ab-w", originDeviceId: "dev-watch" };
    await dispatchClientCommand(hub, devs, sess, abort);
    expect(deliver).toHaveBeenLastCalledWith(abort, "dev-phone", ctx, WATCH);
    for (const originDeviceId of ["dev-other-w", "dev-phone", " dev-watch", ""]) {
      await expect(dispatchClientCommand(hub, devs, sess, { ...abort, originDeviceId }))
        .rejects.toMatchObject({ status: 403, code: "mobile_companion_mismatch" });
    }
    expect(deliver).toHaveBeenCalledTimes(1);
    const ab = { id: 2, conversationId: 1, ...buildTurnAbortedEntryDraft({ abortedAt: 1796365516903, abortedTaskId: 10312, source: WATCH }) };
    ok(TurnAbortedEntry.is(ab as never));
    const d = buildMainBrainDeltaContext({
      orderedEntries: [ab as never], excludeEntryIds: new Set(), queuedInputEntryIds: new Set(), resetSession: false, envs: [], redact: (t) => t,
    });
    ok(d.deltaPrefix.includes("[KULO_TURN_ABORTED]"), d.deltaPrefix.includes("Apple Watch"));
  });
});
