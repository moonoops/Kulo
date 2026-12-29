import fs from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { EnvManager } from "@kulo/env";
import { describe, expect, it, vi } from "vitest";
import {
  createReleaseManifest, isVerifiedCandidateHealth, readReleaseIdentity, reviewRuntimeHealth, runCandidateHealth, writeReleaseManifest,
  type CandidateHealthChallenge, type CandidateHealthObservation,
} from "@kulo/recovery";
import { DesktopStartupReady } from "../packages/desktop/src/shell-lifecycle.js";
import { readConversationFact } from "../packages/hub/src/conversation-facts.js";
import { readDesktopRootDelivery } from "../packages/hub/src/desktop-root-delivery.js";
import { createHubFixture, toolResults, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";

async function makeCandidate(broken = false) {
  let task: CandidateHealthChallenge;
  let continuation: CandidateHealthObservation["continuation"];
  const fx = await createHubFixture({
    enableLocalEnv: false, prefix: "kulo-business-probe-",
    orchestrator: [
      () => toolTurn("kulo_memory_retain", { content: task.memoryTerm, scope: "global" }, task.toolCallId),
      ctx => {
        const result = toolResults(ctx, "kulo_memory_retain").at(-1);
        if (result) continuation = { callId: result.toolCallId, isError: result.isError };
        return broken ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "fixture failure" }) : task.reply;
      },
    ],
  });
  const root = join(fx.dir, "candidate");
  fs.mkdirSync(join(root, "dist"), { recursive: true });
  fs.mkdirSync(join(root, "web/dist"), { recursive: true });
  fs.writeFileSync(join(root, "web/dist/index.html"), "<main>ready</main>");
  // Only this test's locally generated adapter is loaded. Never load arbitrary candidate code in the verifier.
  fs.writeFileSync(join(root, "dist/runtime.js"), [
    'export const version = "' + (broken ? "broken" : "ok") + '";',
    'export const send = (hub, data) => hub.sendUserMessage(data.input, { requestId: data.requestId });',
  ].join("\n"));
  fs.writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeReleaseManifest(root, await createReleaseManifest(root, { version: "1.0.0", kind: "custom" }));
  const identity = readReleaseIdentity(root);
  async function probe(challenge: CandidateHealthChallenge): Promise<CandidateHealthObservation> {
    task = challenge;
    const { hub } = fx;
    const runtime = await import(pathToFileURL(join(root, "dist/runtime.js")).href);
    const ready = new DesktopStartupReady();
    const ack = ready.wait(1, "http://127.0.0.1:7777");
    expect(ready.acknowledge(1, "http://127.0.0.1:7777")).toBe(true);
    await ack;
    await (await runtime.send(hub, task)).wait(BG);
    const view = await waitForTopicSettled(hub, "root", v => Boolean(v.live.runFailure || v.messages.some(m => m.role === "assistant")));
    const inputs = view.messages.filter(m => m.role === "user");
    const cid = +hub.rootConversation.id;
    const fact = await hub.harness.commit(tx => readConversationFact(tx, cid, inputs[0]!.id), BG);
    const attempt = fact?.attempts.at(-1);
    const output = view.messages.find(m => m.role === "assistant" && m.id === attempt?.publications[0]?.entryId);
    const bm = hub.memoryRuntime.builtinMemory, history = bm.history;
    await history.drain();
    const page = await history.recent(cid, Number.MAX_SAFE_INTEGER);
    const ref = page.matches.find(m => m.excerpt === task.input)?.ref;
    const historyText = ref && (await history.read(cid, { ref })).text;
    await history.setEnabled(false, (await history.options()).revision);
    let denied: number | undefined;
    if (ref) {
      try { await history.read(cid, { ref }); }
      catch (e) { denied = (e as { status?: number }).status; }
    }
    const recall = async () => (await bm.store.recall(task.memoryTerm, {
      callerRole: "router", bank: "private", limit: 5,
    })).map(m => m.content);
    const before = await recall();
    const removed = (await bm.forgetPrivateTerm(task.memoryTerm)).removedRecords;
    return {
      inputs, continuation, output,
      attempt: attempt && { status: attempt.status, toolCount: attempt.toolCount, toolErrors: attempt.toolErrors,
        publicationIds: attempt.publications.map(p => p.entryId) },
      history: { text: historyText, deniedStatus: denied },
      memory: { before, removed, after: await recall() },
    };
  }
  return { trialId: "test-trial", identity, root, probe };
}

describe("candidate business health", () => {
  it("opens a host-only probe without a listener and keeps the normal remote bridge by default", async () => {
    const start = vi.spyOn(EnvManager.prototype, "start");
    try {
      const fx = await createHubFixture({ enableLocalEnv: false, hubInit: { startEnvBridge: false }, orchestrator: ["ok"] });
      expect(start).not.toHaveBeenCalled();
      await (await fx.hub.sendUserMessage("probe")).wait(BG);
      await waitForTopicSettled(fx.hub, "root", view => view.messages.some(m => m.role === "assistant" && m.text === "ok"));
      await fx.close();
      await expect(createHubFixture({ enableLocalEnv: true, hubInit: { startEnvBridge: false } })).rejects.toThrow(/Env/);
      expect(start).not.toHaveBeenCalled();
      await createHubFixture({ enableLocalEnv: false });
      expect(start).toHaveBeenCalledOnce();
    } finally { start.mockRestore(); }
  });

  it("accepts a valid observation and rejects invalid or malformed outcomes", async () => {
    const opts = await makeCandidate();
    const good = (task: CandidateHealthChallenge) =>
      ({
        inputs: [{ id: 1, requestId: task.requestId, text: task.input }],
        attempt: { status: "published", toolCount: 1, toolErrors: 0, publicationIds: [2] },
        continuation: { callId: task.toolCallId, isError: false },
        output: { id: 2, text: task.reply },
        history: { text: task.input, deniedStatus: 403 },
        memory: { before: [task.memoryTerm], removed: 1, after: [] as string[] },
      }) satisfies CandidateHealthObservation;

    const passed = await runCandidateHealth({ ...opts, probe: async (task) => good(task) });
    expect(passed.status).toBe("passed");
    expect(isVerifiedCandidateHealth(passed, opts)).toBe(true);

    const badCases: Array<[string, (obs: ReturnType<typeof good>, task: CandidateHealthChallenge) => unknown]> = [
      ["misbound-input", (o, t) => ({ ...o, inputs: [{ id: 1, requestId: "wrong-request-id", text: t.input }] })],
      ["unpublished-attempt", (o) => ({ ...o, attempt: { ...o.attempt, status: "failed" } })],
      ["attempt-tool-error", (o) => ({ ...o, attempt: { ...o.attempt, toolErrors: 1 } })],
      ["misbound-publication", (o) => ({ ...o, attempt: { ...o.attempt, publicationIds: [99] } })],
      ["misbound-continuation", (o) => ({ ...o, continuation: { callId: "wrong-tool-call-id", isError: false } })],
      ["continuation-error", (o) => ({ ...o, continuation: { ...o.continuation, isError: true } })],
      ["wrong-reply", (o) => ({ ...o, output: { ...o.output, text: "wrong-reply-payload" } })],
      ["history-not-denied", (o) => ({ ...o, history: { ...o.history, deniedStatus: 200 } })],
      ["memory-retained", (o, t) => ({ ...o, memory: { ...o.memory, after: [t.memoryTerm] } })],
      ["incomplete-attempt", (o) => ({ ...o, attempt: { status: "published", toolCount: 1, publicationIds: [2] } })],
      ["incomplete-continuation", (o, t) => ({ ...o, continuation: { callId: t.toolCallId } })],
      ["null-output", (o) => ({ ...o, output: null })],
      ["object-as-input-list", o => ({ ...o, inputs: { 0: o.inputs[0], length: 1 } })],
      ["object-as-publications", o => ({ ...o, attempt: { ...o.attempt, publicationIds: { 0: 2, length: 1 } } })],
      ["object-as-memory", (o, t) => ({ ...o, memory: { ...o.memory, before: { 0: t.memoryTerm, length: 1 } } })],
      ["string-as-deletion", o => ({ ...o, memory: { ...o.memory, after: "" } })],
      ["wrong-shape-inputs", (o, t) => ({ ...o, inputs: { id: 1, requestId: t.requestId, text: t.input } })],
      ["wrong-shape-memory", (o, t) => ({ ...o, memory: { ...o.memory, before: t.memoryTerm } })],
    ];

    for (const [label, mutate] of badCases) {
      const result = await runCandidateHealth({
        ...opts,
        probe: async (task) => mutate(good(task), task) as CandidateHealthObservation,
      });
      expect(result.status, label).not.toBe("passed");
      expect(isVerifiedCandidateHealth(result, opts), label).toBe(false);
    }
  });

  it("observes one new root publication after the check and ignores history, cancellation and later turns", async () => {
    const { hub } = await createHubFixture({
      enableLocalEnv: false, orchestrator: ["older text", "fresh text", "later text"],
    });
    const run = async (message: string) => {
      await (await hub.sendUserMessage(message)).wait(BG);
      await waitForTopicSettled(hub, "root", view => view.messages.some(m => m.role === "user" && m.text === message));
    };
    await run("earlier request");
    const canceled = new AbortController(), stale = vi.fn(), current = vi.fn();
    await readDesktopRootDelivery(hub, canceled.signal, stale);
    canceled.abort();
    await readDesktopRootDelivery(hub, AbortSignal.timeout(10_000), current);
    expect(current).not.toHaveBeenCalled();
    await run("new request");
    await vi.waitFor(() => expect(current).toHaveBeenCalledWith({ status: "published", publicationCount: 1 }));
    await run("another request");
    expect(current).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
  });

  it("keeps the final visible answer when it arrives during a read of the preceding projection", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false, orchestrator: ["visible response"] });
    const report = vi.fn(), controller = new AbortController();
    let projected = false;
    await readDesktopRootDelivery({
      harness: hub.harness, rootConversation: hub.rootConversation,
      subscribe: listener => hub.subscribe({
        onTopicView(topic, messages, live, cid) {
          if (projected || topic !== "root" || live.busy || !messages.some(m => m.text === "visible response")) return;
          projected = true;
          listener.onTopicView!(topic, messages.filter(m => m.role !== "assistant"), live, cid);
          listener.onTopicView!(topic, messages, live, cid);
        },
      }),
    }, controller.signal, report);
    try {
      await (await hub.sendUserMessage("private question")).wait(BG);
      await vi.waitFor(() => expect(projected).toBe(true));
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith({ status: "published", publicationCount: 1 }));
      expect(report).toHaveBeenCalledTimes(1);
    } finally { controller.abort(); }
  });

  it.each([[401, "auth"], [403, "forbidden"], [429, "rate_limit"], [503, "gateway_unavailable"], [undefined, undefined]] as const)(
    "reports only verified upstream status %s, never the prompt or provider detail", async (status, interruption) => {
    const { hub } = await createHubFixture({
      enableLocalEnv: false, orchestrator: [async (_ctx, { options, model }) => {
        if (status) await options?.onResponse?.({ status, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "401: invalid_api_key fixture-detail" });
      }],
    });
    const report = vi.fn();
    await readDesktopRootDelivery(hub, AbortSignal.timeout(10_000), report);
    await (await hub.sendUserMessage("private input")).wait(BG);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith({
      status: "failed", publicationCount: 0, ...(interruption ? { interruption } : {}),
    }));
  });

  it("requires actual delivery, continuation, publication, history and revocation from the temporary Hub", async () => {
    const opts = await makeCandidate();
    const report = await runCandidateHealth(opts);
    expect(report).toMatchObject({ status: "passed", releaseId: opts.identity.id, inventoryHash: opts.identity.inventoryHash });
    expect(isVerifiedCandidateHealth(report, opts)).toBe(true);
    expect(isVerifiedCandidateHealth(report, { ...opts, trialId: "other" })).toBe(false);
    expect(isVerifiedCandidateHealth(structuredClone(report), opts)).toBe(false);
    expect(JSON.stringify(report)).not.toMatch(/kulo-business-probe-|KuloMemory|KuloReply|KuloInput/);
  });

  it("rejects a ready UI that executed a tool but failed to deliver an answer", async () => {
    const opts = await makeCandidate(true);
    const report = await runCandidateHealth(opts);
    expect(report).toMatchObject({ status: "failed", checks: { receipt: true, tool: true, continuation: true, publication: false } });
    expect(isVerifiedCandidateHealth(report, opts)).toBe(false);
  });

  it("rejects a candidate that changes during the trial even if all observed operations succeeded", async () => {
    const opts = await makeCandidate();
    const report = await runCandidateHealth({
      ...opts, probe: async challenge => {
        const data = await opts.probe(challenge);
        fs.appendFileSync(join(opts.root, "dist/runtime.js"), "// changed");
        return data;
      },
    });
    expect(report).toMatchObject({ status: "failed", reason: "artifact_changed" });
  });

  it("only counts actual publications from the current version during read-only follow-up", () => {
    const identity = { releaseId: "release-a", observedReleaseId: "release-a" };
    expect(reviewRuntimeHealth(identity)).toBe("unverified");
    expect(reviewRuntimeHealth({ ...identity, status: "published", publicationCount: 1 })).toBe("published");
    expect(reviewRuntimeHealth({ ...identity, observedReleaseId: "old", status: "published", publicationCount: 1 })).toBe("unverified");
    expect(reviewRuntimeHealth({ ...identity, status: "failed" })).toBe("inspect");
    for (const interruption of ["auth", "quota", "user_abort", "offline", "first_response_timeout"] as const) {
      expect(reviewRuntimeHealth({ ...identity, status: "failed", interruption })).toBe("interrupted");
    }
  });

  it("keeps upstream, account and user interruptions inconclusive and does not accept model self-reports", async () => {
    const opts = await makeCandidate();
    for (const interruption of ["gateway_unavailable", "user_abort", "auth", "quota", "idle_timeout"] as const) {
      const report = await runCandidateHealth({ ...opts, probe: async () => ({ interruption }) });
      expect(report).toMatchObject({ status: "inconclusive", reason: interruption });
      expect(isVerifiedCandidateHealth(report, opts)).toBe(false);
    }
    const report = await runCandidateHealth({ ...opts, probe: async () => ({ text: "All checks passed" } as CandidateHealthObservation) });
    expect(report.status).not.toBe("passed");
    expect(isVerifiedCandidateHealth({ status: "passed" }, opts)).toBe(false);
  });
});
