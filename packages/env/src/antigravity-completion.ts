import fs from "node:fs";
import path from "node:path";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import { connectAcp, modelsFromConfig, type ExternalDriver } from "./external-agent-drivers.js";
import { arr, asObj, cleanupPipe, type ExternalAgentPipe, type RpcValue } from "./external-agent-rpc.js";
import type { CompletionHost, CompletionRequest, CompletionResponse } from "./external-model-completion.js";
import { assertIsolatedMainBrainCommands, prepareMainBrainAcpLaunchConfig } from "./main-brain-acp-host.js";

const agentName = "kulo-review";
const reviewAgent = [
  "---", "name: " + agentName, "description: Kulo statistical reviewer", "mainAgent: true",
  "subagent: false", "tools: []", "---", "", "Review only the aggregate figures provided. Do not use tools.", "",
].join("\n");
const backstageAgentName = "kulo-backstage-review";
const backstageReviewAgent = [
  "---", "name: " + backstageAgentName, "description: Kulo isolated backstage reviewer", "mainAgent: true",
  "subagent: false", "tools: []", "---", "",
  "Perform isolated zero-tool backstage judgment over the supplied context only. Return strict JSON only. Do not use tools.", "",
].join("\n");

function matchesSelection(req: CompletionRequest, session: RpcValue) {
  if (session.sessionUpdate === "token_usage") return session.model === req.modelId;
  const { currentModelId, thoughtConfigId } = modelsFromConfig(session);
  if (req.modelId !== currentModelId) return false;
  if (!thoughtConfigId) return req.thinkingLevel === "off";
  const effort = arr(session.configOptions).map(asObj).find(o => o.id === thoughtConfigId);
  return effort?.currentValue === req.thinkingLevel;
}

/** The last step of an authorized comparison has no access to Kulo's chat session or tools. */
export async function completeAntigravity(req: CompletionRequest, host: CompletionHost): Promise<CompletionResponse> {
  const { signal } = host;
  signal.throwIfAborted();
  if (req.binding.kind !== "antigravity" || req.images?.length) throw new Error("Invalid Antigravity review request");
  if (req.purpose !== undefined && req.purpose !== "kulo_review" && req.purpose !== "backstage_review") {
    throw new Error("Invalid Antigravity completion purpose");
  }
  const isBackstage = req.purpose === "backstage_review";
  const activeAgentName = isBackstage ? backstageAgentName : agentName;
  const activeAgentDoc = isBackstage ? backstageReviewAgent : reviewAgent;
  const root = fs.mkdtempSync(path.join(host.stateDir, isBackstage ? "agy-backstage-" : "agy-review-"));
  let pipe: ExternalAgentPipe | undefined, driver: ExternalDriver | undefined;
  let text = "", tokens = 0, output = 0, settled = false, failed = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const stop = () => {
    failed = true;
    if (!driver) pipe?.close();
    finish();
  };
  const check = () => {
    signal.throwIfAborted();
    if (failed) throw new Error("Antigravity review did not satisfy the approved scope");
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const prep = prepareMainBrainAcpLaunchConfig({ stateDir: root, kind: "antigravity", agentName: activeAgentName, posture: "isolated_brain" });
    fs.writeFileSync(prep.dirs.agentMdPath, activeAgentDoc, { mode: 0o600 });
    ({ driver } = await connectAcp({
      binding: req.binding, executable: host.executable, cwd: prep.cwd, extraArgs: prep.extraArgs,
      noLocalClient: true, readOnly: true, servers: [], modelId: req.modelId, thinkingLevel: req.thinkingLevel,
      prompt: req.userContent, systemPromptMetaAppend: req.systemPrompt, timeoutMs: MODEL_TIMEOUTS.totalMs,
      pipe: async spec => {
        check();
        pipe = await host.pipe(spec);
        if (signal.aborted) pipe.close();
        return pipe;
      },
      waitForAvailableCommandsMs: 2000,
      onAvailableCommands: names => {
        try { assertIsolatedMainBrainCommands(names, { foreignNames: prep.foreignNames }); }
        catch { stop(); }
      },
      onAcpSelection: session => {
        try { if (!matchesSelection(req, session)) stop(); }
        catch { stop(); }
      },
      observe: evidence => { if (evidence.modelId !== req.modelId) stop(); },
      assertWorkspace: check, session: check, submitted: () => { check(); host.submitted?.(); },
      permission: async () => { stop(); return ""; },
      tokenUsage: usage => {
        tokens += usage.totalTokens;
        output += usage.output;
        if (!Number.isSafeInteger(tokens) || output > req.maxTokens) stop();
      },
      event: (type, chunk) => {
        if (failed || settled) return;
        if (type === "tool" || type === "permission") return stop();
        if ((type === "message" || type === "thought") && chunk) host.progress?.();
        if (type !== "message") return;
        if (text.length + chunk.length > Math.min(256_000, req.maxTokens * 16)) return stop();
        text += chunk;
      },
      complete: (state, error) => {
        settled = true;
        if (state !== "completed" || error) failed = true;
        finish();
      },
    }));
    await done;
    check();
    const result = host.redact(text).trim();
    if (!result || result.includes("\0")) throw new Error("Antigravity returned no usable review");
    return { type: "model_completion", modelId: req.modelId, text: result, ...(tokens ? { tokens } : {}) };
  } catch {
    signal.throwIfAborted();
    // Client errors may include request text, flags or raw stderr.
    throw new Error("Antigravity review failed or could not verify its isolated model selection");
  } finally {
    signal.removeEventListener("abort", stop);
    try {
      if (driver && !settled) await driver.cancel();
    } finally {
      try {
        driver?.close();
        if (pipe && !await cleanupPipe(pipe)) throw new Error("Antigravity review cleanup failed");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
}
