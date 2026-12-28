import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import { externalRuntimePaths } from "./external-agent-drivers.js";
import { parsePiModelRef } from "./external-agent-pi.js";
import { asObj, asStr, cleanupPipe, parseJson, type ExternalAgentPipe } from "./external-agent-rpc.js";
import { isExternalAgentResponse } from "./external-agent-validation.js";
import type { CompletionHost, CompletionRequest, CompletionResponse } from "./external-model-completion.js";
import { preparePiRunDir } from "./pi-isolation.js";

// Pi's prompt RPC starts an agent loop and has no per-request output limit.
// A single private adapter calls the installed Pi's own model registry. The
// RPC input/notify pair keeps payloads off disk and out of shell arguments.
const adapter = String.raw`
export default function (pi) {
  let started = false;
  pi.on("session_start", (_event, ctx) => {
    if (started) return;
    started = true;
    // The RPC reader starts after the session_start hook returns.
    void complete(ctx).catch(() => ctx.ui.notify("kulo_completion_failed", "error"));
  });

  async function complete(ctx) {
    const model = ctx.model;
    if (!model || pi.getActiveTools().length || !ctx.modelRegistry.streamSimple) throw Error();
    const modelId = model.provider + "/" + model.id;
    const thinkingLevel = ctx.thinkingLevel;
    const q = JSON.parse(await ctx.ui.input(JSON.stringify({ modelId, thinkingLevel })));
    if (modelId !== q.modelId || thinkingLevel !== q.thinkingLevel ||
        (q.purpose !== undefined && q.purpose !== "kulo_review" && q.purpose !== "backstage_review") ||
        (q.images?.length && !model.input?.includes("image"))) throw Error();
    const content = q.images?.length ? [
      ...(q.userContent ? [{ type: "text", text: q.userContent }] : []),
      ...q.images.map(img => ({ type: "image", data: img.data, mimeType: img.mimeType })),
    ] : q.userContent;
    const maxTokens = model.maxTokens > 0 ? Math.min(q.maxTokens, model.maxTokens) : q.maxTokens;
    const stream = ctx.modelRegistry.streamSimple(model, {
      systemPrompt: q.systemPrompt,
      messages: [{ role: "user", content, timestamp: Date.now() }],
    }, {
      disableNativeTools: true, cacheRetention: "none", maxRetries: 0, maxTokens,
      timeoutMs: ${MODEL_TIMEOUTS.totalMs}, websocketConnectTimeoutMs: ${MODEL_TIMEOUTS.connectMs},
      ...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }),
    });
    for await (const event of stream) {
      if ((event.type === "text_delta" || event.type === "thinking_delta") && event.delta) {
        // Emit no text or reasoning. A transport heartbeat is not generation progress.
        ctx.ui.notify("kulo_completion_progress", "info");
      }
    }
    const response = await stream.result();
    if (response.role !== "assistant" || response.stopReason !== "stop" ||
        response.provider !== model.provider || response.model !== model.id ||
        response.content.some(part => part.type !== "text" && part.type !== "thinking") ||
        response.usage?.output > maxTokens) throw Error();
    const text = response.content.filter(part => part.type === "text").map(part => part.text).join("\n");
    ctx.ui.notify(JSON.stringify({
      type: "model_completion", modelId, text,
      tokens: response.usage?.totalTokens, costUSD: response.usage?.cost?.total,
    }), "info");
  }
}
`;

export async function completePi(req: CompletionRequest, host: CompletionHost): Promise<CompletionResponse> {
  const { modelId, thinkingLevel, systemPrompt, userContent, maxTokens, images, purpose } = req;
  if (purpose !== undefined && purpose !== "kulo_review" && purpose !== "backstage_review") {
    throw new Error("Invalid Pi completion purpose");
  }
  const model = parsePiModelRef(modelId);
  if (!model || model.provider.startsWith("-") || model.modelId.startsWith("-")) throw new Error("Invalid Pi model");
  const run = preparePiRunDir({ stateDir: host.stateDir, mode: "probe" });
  const file = path.join(run.agentDir, "kulo-completion.mjs");
  let pipe: ExternalAgentPipe | undefined;
  let abort: (() => void) | undefined;
  try {
    fs.writeFileSync(file, adapter, { flag: "wx", mode: 0o600 });
    const decoder = new StringDecoder("utf8");
    let buffer = "", sent = false, done = false;
    let resolve!: (value: CompletionResponse) => void, reject!: (e: Error) => void;
    const result = new Promise<CompletionResponse>((yes, no) => { resolve = yes; reject = no; });
    const fail = (message = "Pi could not complete a tool-free request") => {
      done = true;
      reject(new Error(message));
    };
    const line = (raw: string) => {
      const event = asObj(parseJson(raw));
      if (event.type !== "extension_ui_request") return fail();
      if (!sent && event.method === "input") {
        const id = asStr(event.id);
        const state = asObj(parseJson(asStr(event.title)));
        if (!pipe || !id || id.length > 200 || state.modelId !== modelId || state.thinkingLevel !== thinkingLevel) {
          return fail("Pi could not confirm the selected model and thinking level");
        }
        if (host.signal.aborted) return fail();
        host.submitted?.();
        sent = true;
        const value = JSON.stringify({ modelId, thinkingLevel, systemPrompt, userContent, maxTokens, images, purpose });
        pipe.write(JSON.stringify({ type: "extension_ui_response", id, value }) + "\n");
        return;
      }
      if (!sent || event.method !== "notify" || event.notifyType !== "info") return fail();
      if (event.message === "kulo_completion_progress") return host.progress?.();
      const answer = parseJson(asStr(event.message));
      if (!isExternalAgentResponse(answer) || answer.type !== "model_completion" || answer.modelId !== modelId || answer.firstResponseMs !== undefined) return fail();
      host.progress?.();
      done = true;
      resolve(answer);
    };
    pipe = await host.pipe({
      cwd: run.agentDir, executable: host.executable, isolated: false, readOnly: true,
      runtimePaths: externalRuntimePaths(host.executable),
      env: { PI_CODING_AGENT_DIR: run.agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
      args: ["--mode", "rpc", "--offline", "--agent-dir", run.agentDir,
        "--no-session", "--no-tools", "--no-mcp", "--no-extensions", "--no-skills",
        "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
        "--provider", model.provider, "--model", model.modelId, "--thinking", thinkingLevel, "-e", file],
      onStdout: chunk => {
        if (done) return;
        buffer += decoder.write(chunk);
        if (buffer.length > 1_500_000) return fail();
        let nl: number;
        while (!done && (nl = buffer.indexOf("\n")) >= 0) {
          const raw = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          try { line(raw); } catch { fail(); }
        }
      },
      // Provider diagnostics can contain request content or authentication data.
      onStderr: () => {},
    });
    void pipe.exited.then(() => fail(), () => fail());
    abort = () => fail("Pi request aborted");
    if (host.signal.aborted) abort();
    else host.signal.addEventListener("abort", abort, { once: true });
    return await result;
  } finally {
    if (abort) host.signal.removeEventListener("abort", abort);
    try {
      if (pipe) {
        pipe.close();
        if (!await cleanupPipe(pipe)) throw new Error("Pi inference process cleanup is pending");
      }
    } finally {
      run.cleanup();
    }
  }
}
