/** Trusted self-contained health driver run inside an isolated async function after OS checks. */
export const HEALTH_DRIVER: string = String.raw`return await (async () => {
  "use strict";
  const [
    { createHash, randomUUID }, { mkdirSync, mkdtempSync }, { createRequire }, { dirname, join, resolve }, { pathToFileURL },
  ] = await Promise.all([
    import("node:crypto"), import("node:fs"), import("node:module"), import("node:path"), import("node:url"),
  ]);

  const load = (file) => import(pathToFileURL(file).href);
  const hubEntry = createRequire(join(root, "package.json")).resolve("@kulo/hub");
  const hubDir = dirname(hubEntry);
  const fromHub = (name) => import(import.meta.resolve(name, pathToFileURL(hubEntry).href));
  const [
    { KuloHub }, { LocalConnectionVault }, { readConversationFact }, { resolveHubConfig },
    { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall }, { BACKGROUND_CONTEXT: BG },
  ] = await Promise.all([
    load(hubEntry), load(join(hubDir, "connection-vault.js")), load(join(hubDir, "conversation-facts.js")),
    load(join(hubDir, "config.js")), fromHub("@earendil-works/pi-ai"),
    fromHub("@earendil-works/chord/context"),
  ]);

  const collectTools = (ctx) => {
    const names = new Set((ctx.tools ?? []).map((t) => t.name));
    for (const m of ctx.messages) {
      if (m.role !== "system") continue;
      for (const t of m.toolsAdded ?? []) names.add(t.name);
      for (const t of m.toolsRemoved ?? []) names.delete(t.name);
    }
    return names;
  };
  const lastToolResult = (ctx, name) => {
    let idx = -1;
    for (let i = ctx.messages.length - 1; i >= 0; i -= 1) if (ctx.messages[i]?.role === "user") { idx = i; break; }
    if (idx < 0) return undefined;
    return ctx.messages.slice(idx + 1).filter((m) => m.role === "toolResult" && m.toolName === name).at(-1);
  };

  // Synthetic in-memory model provider verifying tool execution and continuation without network.
  const providerId = "openai", modelId = "kulo-health-model";
  const faux = fauxProvider({ provider: providerId, models: [{ id: modelId }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let continuation, turn = 0;
  const dispatch = async (ctx) => {
    if (faux.getPendingResponseCount() < 4) faux.appendResponses([dispatch, dispatch, dispatch, dispatch]);
    if (!collectTools(ctx).has("kulo_dispatch")) return fauxAssistantMessage([fauxText("ok")]);
    const step = turn++;
    if (step === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("kulo_memory_retain", { content: task.memoryTerm, scope: "global" }, { id: task.toolCallId })],
        { stopReason: "toolUse" },
      );
    }
    if (step === 1) {
      const res = lastToolResult(ctx, "kulo_memory_retain");
      if (res && typeof res.toolCallId === "string" && typeof res.isError === "boolean") {
        continuation = { callId: res.toolCallId, isError: res.isError };
      }
      return fauxAssistantMessage([fauxText(task.reply)]);
    }
    return fauxAssistantMessage([], { stopReason: "error", errorMessage: "unexpected turn" });
  };
  faux.setResponses([dispatch, dispatch, dispatch, dispatch, dispatch, dispatch]);

  // Private temporary paths strictly under the isolated scratch cwd (parent owns cleanup).
  const runDir = mkdtempSync(join(resolve(process.cwd()), "kulo-health-"));
  const stateDir = join(runDir, "state"), identityDir = join(runDir, "identity"), localEnvRoot = join(runDir, "workspace");
  for (const dir of [stateDir, identityDir, localEnvRoot]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const keyRoot = resolve(stateDir);
  const connectionVault = new LocalConnectionVault({
    stateDir,
    keyStore: {
      async getOrCreateKey(namespace) {
        return createHash("sha256").update("kulo-synthetic-health-key-v1\x00").update(keyRoot).update("\x00").update(String(namespace)).digest();
      },
      async checkAvailability() {},
    },
  });

  let hub;
  try {
    hub = await KuloHub.open({
      startEnvBridge: false,
      models, providerId, connectionVault,
      config: {
        host: "127.0.0.1", authToken: "kulo-health-" + randomUUID(), envTokens: {},
        watchdogMinutes: 0, inlineDispatchWaitMs: 0, stateDir, identityDir, localEnvRoot, enableLocalEnv: false,
        memory: { ...resolveHubConfig({ stateDir }).memory, enabled: false },
        model: {
          baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions",
          defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off",
        },
      },
    });

    await (await hub.sendUserMessage(task.input, { requestId: task.requestId })).wait(BG);

    const deadline = Date.now() + 10_000;
    let view;
    for (;;) {
      view = await hub.getTopicView("root");
      if (!view.live.busy && (view.live.runFailure || view.messages.some((m) => m.role === "assistant"))) break;
      if (Date.now() >= deadline) {
        if (view.live.busy) throw new Error("root topic settle timeout");
        break;
      }
      await new Promise((done) => setTimeout(done, 25));
    }

    const inputs = view.messages
      .filter((m) => m.role === "user")
      .map((m) => ({ id: m.id, ...(typeof m.requestId === "string" ? { requestId: m.requestId } : {}), text: m.text }));
    const cid = +hub.rootConversation.id, firstId = inputs[0]?.id;
    const fact = Number.isSafeInteger(firstId) && firstId > 0
      ? await hub.harness.commit((tx) => readConversationFact(tx, cid, firstId), BG) : undefined;
    const rawAttempt = fact?.attempts.at(-1);
    const attempt = rawAttempt && {
      status: rawAttempt.status, toolCount: rawAttempt.toolCount, toolErrors: rawAttempt.toolErrors,
      publicationIds: rawAttempt.publications.map((p) => p.entryId),
    };
    const pubId = attempt?.publicationIds[0];
    const rawOutput = pubId === undefined ? undefined : view.messages.find((m) => m.role === "assistant" && m.id === pubId);
    const output = rawOutput && { id: rawOutput.id, text: rawOutput.text };

    const bm = hub.memoryRuntime.builtinMemory, history = bm.history;
    await history.drain();
    const page = await history.recent(cid, Number.MAX_SAFE_INTEGER);
    const ref = page.matches.find((m) => m.excerpt === task.input)?.ref;
    const historyText = ref ? (await history.read(cid, { ref })).text : undefined;
    await history.setEnabled(false, (await history.options()).revision);
    let deniedStatus;
    if (ref) {
      try { await history.read(cid, { ref }); }
      catch (err) { deniedStatus = err?.status; }
    }

    const recall = async () => (await bm.store.recall(task.memoryTerm, {
      callerRole: "router", bank: "private", limit: 5,
    })).map((m) => m.content);
    const before = await recall();
    const removed = (await bm.forgetPrivateTerm(task.memoryTerm)).removedRecords;
    return {
      inputs, attempt, continuation, output,
      history: { text: historyText, deniedStatus },
      memory: { before, removed, after: await recall() },
    };
  } finally {
    await hub?.close();
  }
})();
`;
