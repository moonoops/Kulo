import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  applyPiNativeMediaPatchCapabilities,
  canPiModelHandleNativeMedia,
  connectPi,
  createPiNativeMediaPatchSession,
  hasPiNativeRpcMediaSupport,
  normalizePiAudioMimeType,
  normalizePiVideoMimeType,
  PI_CAPABILITY_HINTS,
  PI_NATIVE_MEDIA_MAX_FILE_BYTES,
  PI_NATIVE_MEDIA_PATCH_DISABLE_ENV,
  PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV,
  resolvePiModelNativeMediaSupport,
  resolvePiPatchMediaAttachments,
} from "@kulo/env";
import type { ExternalAgentInputAttachment } from "@kulo/protocol";
import { createExternalPipeFactory, resolveExternalExecutable } from "../packages/env/src/external-agent-drivers.js";
import type { ExternalAgentPipe, ExternalAgentPipeOptions } from "../packages/env/src/external-agent-rpc.js";
import { buildMainBrainAttachmentPromptContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { autoCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

autoCleanup();

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const WAV_FIXTURE = Buffer.concat([
  Buffer.from("UklGRqQMAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YYAMAAA=", "base64"),
  Buffer.alloc(1024),
]);
const MP4_FIXTURE = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypmp42\x00\x00\x00\x00mp42isom", "ascii"),
  Buffer.alloc(2048, 0x11),
]);
const M4A_FIXTURE = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypM4A \x00\x00\x00\x00M4A isom", "ascii"),
  Buffer.alloc(1024, 0x22),
]);

const prevDisableEnv = process.env[PI_NATIVE_MEDIA_PATCH_DISABLE_ENV];
const prevManifestEnv = process.env[PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV];
const extraCleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  if (prevDisableEnv === undefined) delete process.env[PI_NATIVE_MEDIA_PATCH_DISABLE_ENV];
  else process.env[PI_NATIVE_MEDIA_PATCH_DISABLE_ENV] = prevDisableEnv;
  if (prevManifestEnv === undefined) delete process.env[PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV];
  else process.env[PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV] = prevManifestEnv;
  while (extraCleanups.length) {
    const fn = extraCleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

function createMockPiPipe(
  handler: (cmd: Record<string, unknown>, emit: (obj: Record<string, unknown>) => void) => void | Promise<void>,
) {
  const capturedSpecs: ExternalAgentPipeOptions[] = [];
  const pipeFactory = async (spec: ExternalAgentPipeOptions): Promise<ExternalAgentPipe> => {
    capturedSpecs.push(spec);
    let resolveExit!: (code: number) => void;
    let exitedDone = false;
    const exited = new Promise<number>((r) => { resolveExit = r; });
    const emit = (obj: Record<string, unknown>) => {
      spec.onStdout(Buffer.from(`${JSON.stringify(obj)}\n`, "utf8"));
    };
    let buf = "";
    const finishExit = (code = 0) => {
      if (exitedDone) return;
      exitedDone = true;
      resolveExit(code);
    };
    return {
      write: (data: string) => {
        buf += data;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          void Promise.resolve(handler(parsed, emit));
        }
      },
      close: () => finishExit(0),
      exited,
      cleanup: async () => { finishExit(0); return true; },
    };
  };
  return { capturedSpecs, pipeFactory };
}

async function loadGeneratedExtension(extensionPath: string, manifestPath: string) {
  process.env[PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV] = manifestPath;
  const mod = await import(`${pathToFileURL(extensionPath).href}?t=${Date.now()}-${Math.random()}`);
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  mod.default({
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
  });
  return {
    emitBeforeProviderRequest: (payload: unknown, model: Record<string, unknown>) => {
      const fns = handlers.get("before_provider_request") ?? [];
      let cur = payload;
      for (const fn of fns) {
        const next = fn({ type: "before_provider_request", payload: cur }, { model });
        if (next !== undefined) cur = next;
      }
      return cur;
    },
  };
}

describe("Pi native media patch module — strict isolation & model gating", () => {
  it("enables native audio+video ONLY for supported Pi models and leaves all other models & non-Pi agents untouched", () => {
    expect(resolvePiModelNativeMediaSupport("google-ai-ultra/gemini-4-neon")).toEqual({ audio: true, video: true });
    expect(resolvePiModelNativeMediaSupport("google-ai-ultra/gemini-4-carbon")).toEqual({ audio: true, video: true });
    expect(resolvePiModelNativeMediaSupport("google-ai-ultra/gemini-3.5-flash-lite")).toEqual({ audio: true, video: true });
    expect(resolvePiModelNativeMediaSupport("google/gemini-2.5-pro")).toEqual({ audio: true, video: true });
    expect(resolvePiModelNativeMediaSupport("google-vertex/gemini-3.5-flash")).toEqual({ audio: true, video: true });
    const openRouterSupport = resolvePiModelNativeMediaSupport("openrouter/google/gemini-4-neon");
    expect(openRouterSupport).toMatchObject({ audio: true, video: true });
    expect(openRouterSupport.audioMimeTypes?.has("audio/mp4")).toBe(true);
    expect(openRouterSupport.audioMimeTypes?.has("audio/opus")).toBe(false);
    expect(openRouterSupport.videoMimeTypes?.has("video/mp4")).toBe(true);
    expect(openRouterSupport.videoMimeTypes?.has("video/3gpp")).toBe(false);

    const openAiAudioSupport = resolvePiModelNativeMediaSupport("openai/gpt-4o-audio-preview");
    expect(openAiAudioSupport).toMatchObject({ audio: true, video: false });
    expect(openAiAudioSupport.audioMimeTypes?.has("audio/mpeg")).toBe(true);
    expect(openAiAudioSupport.audioMimeTypes?.has("audio/wav")).toBe(true);
    expect(openAiAudioSupport.audioMimeTypes?.has("audio/mp4")).toBe(false);
    expect(canPiModelHandleNativeMedia("pi", "openai/gpt-4o-audio-preview", {
      kind: "audio", mimeType: "audio/mpeg", size: 1024,
    })).toBe(true);
    expect(canPiModelHandleNativeMedia("pi", "openai/gpt-4o-audio-preview", {
      kind: "audio", mimeType: "audio/mp4", size: 1024,
    })).toBe(false);

    // Non-chat Gemini models & other providers under Pi MUST stay disabled.
    for (const id of [
      "google-ai-ultra/gemini-imagen-4",
      "google/gemini-embedding-001",
      "google/gemini-tts",
      "anthropic/claude-sonnet-4",
      "anthropic/claude-opus-4",
      "openai/gpt-5.4",
      "openai-codex/gpt-5.4",
      "deepseek/deepseek-chat",
      "xai/grok-4",
      "openrouter/anthropic/claude-sonnet-4",
      "moonshot/kimi-k2.5",
      undefined,
      "bare-model-without-provider",
    ]) {
      expect(resolvePiModelNativeMediaSupport(id), `model=${String(id)}`).toEqual({ audio: false, video: false });
    }

    // Non-Pi external agents are completely untouched.
    const baseHints = { imageInput: true, nativeWebSearch: true };
    expect(applyPiNativeMediaPatchCapabilities("antigravity", "google-ai-ultra/gemini-4-neon", baseHints)).toBe(baseHints);
    expect(applyPiNativeMediaPatchCapabilities("claude-code", "google-ai-ultra/gemini-4-neon", baseHints)).toBe(baseHints);
    expect(applyPiNativeMediaPatchCapabilities("codex", "google-ai-ultra/gemini-4-neon", baseHints)).toBe(baseHints);
    expect(applyPiNativeMediaPatchCapabilities("pi", "anthropic/claude-sonnet-4", baseHints)).toBe(baseHints);
    expect(applyPiNativeMediaPatchCapabilities("pi", "google-ai-ultra/gemini-4-neon", baseHints)).toEqual({
      ...baseHints,
      audioInput: true,
      videoInput: true,
    });

    // Global kill switch disables everything cleanly.
    process.env[PI_NATIVE_MEDIA_PATCH_DISABLE_ENV] = "1";
    expect(resolvePiModelNativeMediaSupport("google-ai-ultra/gemini-4-neon")).toEqual({ audio: false, video: false });
    expect(canPiModelHandleNativeMedia("pi", "google-ai-ultra/gemini-4-neon", {
      kind: "audio", mimeType: "audio/mp4", size: 1024,
    })).toBe(false);
  });

  it("normalizes supported audio/video MIMEs and enforces size limits", () => {
    expect(normalizePiAudioMimeType("audio/m4a")).toBe("audio/mp4");
    expect(normalizePiAudioMimeType("audio/mp3")).toBe("audio/mpeg");
    expect(normalizePiAudioMimeType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizePiVideoMimeType("video/mp4")).toBe("video/mp4");
    expect(normalizePiVideoMimeType("video/quicktime")).toBe("video/quicktime");
    expect(normalizePiVideoMimeType("video/x-matroska")).toBeUndefined();

    expect(canPiModelHandleNativeMedia("pi", "google-ai-ultra/gemini-4-neon", {
      kind: "audio", mimeType: "audio/mp4", size: 65_000,
    })).toBe(true);
    expect(canPiModelHandleNativeMedia("pi", "google-ai-ultra/gemini-4-neon", {
      kind: "video", mimeType: "video/mp4", size: PI_NATIVE_MEDIA_MAX_FILE_BYTES,
    })).toBe(true);
    expect(canPiModelHandleNativeMedia("pi", "google-ai-ultra/gemini-4-neon", {
      kind: "video", mimeType: "video/mp4", size: PI_NATIVE_MEDIA_MAX_FILE_BYTES + 1,
    })).toBe(false);
    expect(canPiModelHandleNativeMedia("pi", "anthropic/claude-sonnet-4", {
      kind: "audio", mimeType: "audio/mp4", size: 65_000,
    })).toBe(false);
  });

  it("auto-defers when a future Pi get_state advertises native RPC media support", () => {
    expect(hasPiNativeRpcMediaSupport({ sessionId: "abc" })).toBe(false);
    expect(hasPiNativeRpcMediaSupport({ capabilities: { audio: true } })).toBe(true);
    expect(hasPiNativeRpcMediaSupport({ rpcCapabilities: { media: true } })).toBe(true);
    expect(hasPiNativeRpcMediaSupport({ promptCapabilities: { audio: true } })).toBe(true);
  });
});

describe("Pi native media patch extension execution & security invariants", () => {
  it("injects audio & video blocks into google-interactions, google-generative-ai, and openrouter payloads with zero prompt markers", async () => {
    const dir = useTempDir("kulo-pi-patch-ext-");
    const agentDir = path.join(dir, "agent");
    const inputsDir = path.join(dir, "inputs");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });

    const audioPath = path.join(inputsDir, "e1-a01-voice.m4a");
    const videoPath = path.join(inputsDir, "e1-v01-clip.mp4");
    fs.writeFileSync(audioPath, M4A_FIXTURE);
    fs.writeFileSync(videoPath, MP4_FIXTURE);

    const session = createPiNativeMediaPatchSession({
      agentDir,
      modelId: "google-ai-ultra/gemini-4-neon",
      inputsDir,
    });
    expect(session).toBeDefined();

    const prompt1 = "[2026-12-21T23:55:00+08:00]\nListen and watch";
    const prompt2 = "[2026-12-21T23:55:10+08:00]\nFollow-up steer audio";
    const reg1 = session!.registerTurnMedia(prompt1, [
      { id: "att_a1", name: "voice.m4a", mimeType: "audio/mp4", path: audioPath, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE) },
      { id: "att_v1", name: "clip.mp4", mimeType: "video/mp4", path: videoPath, size: MP4_FIXTURE.length, sha256: sha256(MP4_FIXTURE) },
    ]);
    expect(reg1).toHaveLength(2);

    const ext = await loadGeneratedExtension(session!.extensionPath, session!.manifestPath);

    // 1. google-interactions (also verifies matching when Pi appends image resize hints after `\n\n`)
    const interactionsPayload = {
      model: "gemini-4-neon",
      store: false,
      stream: true,
      input: [
        { type: "user_input", content: [{ type: "text", text: "Earlier plain turn" }] },
        { type: "model_output", content: [{ type: "text", text: "Ok" }] },
        { type: "user_input", content: [{ type: "text", text: `${prompt1}\n\n[Image: original 2400x1600, displayed at 1200x800]` }] },
      ],
    };
    const outInteractions = ext.emitBeforeProviderRequest(interactionsPayload, {
      provider: "google-ai-ultra",
      id: "gemini-4-neon",
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    }) as { input: Array<{ type: string; content: Array<Record<string, unknown>> }> };

    expect(outInteractions.input[0]!.content).toHaveLength(1);
    expect(outInteractions.input[2]!.content).toHaveLength(3);
    expect(outInteractions.input[2]!.content[1]).toEqual({
      type: "audio",
      mime_type: "audio/mp4",
      data: M4A_FIXTURE.toString("base64"),
    });
    expect(outInteractions.input[2]!.content[2]).toEqual({
      type: "video",
      mime_type: "video/mp4",
      data: MP4_FIXTURE.toString("base64"),
    });

    // 2. Steer turn adds a second manifest entry; each user_input gets only its own media.
    session!.registerTurnMedia(prompt2, [
      { id: "att_a2", name: "voice2.m4a", mimeType: "audio/mp4", path: audioPath, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE) },
    ]);
    const steeredPayload = {
      model: "gemini-4-neon",
      input: [
        { type: "user_input", content: [{ type: "text", text: prompt1 }] },
        { type: "thought", summary: [{ type: "text", text: "thinking" }] },
        { type: "user_input", content: [{ type: "text", text: prompt2 }] },
      ],
    };
    const outSteered = ext.emitBeforeProviderRequest(steeredPayload, {
      provider: "google-ai-ultra",
      id: "gemini-4-neon",
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    }) as { input: Array<{ type: string; content: Array<Record<string, unknown>> }> };
    expect(outSteered.input[0]!.content).toHaveLength(3);
    expect(outSteered.input[2]!.content).toHaveLength(2);
    expect(outSteered.input[2]!.content[1]).toMatchObject({ type: "audio", mime_type: "audio/mp4" });

    // 3. Defense-in-depth: if active model is Anthropic Claude, extension is a complete no-op.
    const claudePayload = {
      model: "claude-sonnet-4",
      messages: [{ role: "user", content: [{ type: "text", text: prompt1 }] }],
    };
    const outClaude = ext.emitBeforeProviderRequest(claudePayload, {
      provider: "anthropic",
      id: "claude-sonnet-4",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
    });
    expect(outClaude).toBe(claudePayload);

    // 4. google-generative-ai uses inlineData parts.
    const geminiPayload = {
      contents: [{ role: "user", parts: [{ text: prompt1 }] }],
    };
    const outGemini = ext.emitBeforeProviderRequest(geminiPayload, {
      provider: "google",
      id: "gemini-2.5-pro",
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    }) as { contents: Array<{ parts: Array<Record<string, unknown>> }> };
    expect(outGemini.contents[0]!.parts).toHaveLength(3);
    expect(outGemini.contents[0]!.parts[1]).toEqual({
      inlineData: { mimeType: "audio/mp4", data: M4A_FIXTURE.toString("base64") },
    });
    expect(outGemini.contents[0]!.parts[2]).toEqual({
      inlineData: { mimeType: "video/mp4", data: MP4_FIXTURE.toString("base64") },
    });

    // 5. OpenRouter google/gemini-* uses input_audio + video_url.
    const openRouterPayload = {
      model: "google/gemini-4-neon",
      messages: [{ role: "user", content: prompt1 }],
    };
    const outOr = ext.emitBeforeProviderRequest(openRouterPayload, {
      provider: "openrouter",
      id: "google/gemini-4-neon",
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
    }) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    expect(outOr.messages[0]!.content).toHaveLength(3);
    expect(outOr.messages[0]!.content[1]).toEqual({
      type: "input_audio",
      input_audio: { data: M4A_FIXTURE.toString("base64"), format: "m4a" },
    });
    expect(outOr.messages[0]!.content[2]).toEqual({
      type: "video_url",
      video_url: { url: `data:video/mp4;base64,${MP4_FIXTURE.toString("base64")}` },
    });
  });

  it("enforces symlink, containment, digest-tamper, and byte-budget security checks", async () => {
    const dir = useTempDir("kulo-pi-patch-sec-");
    const inputsDir = path.join(dir, "inputs");
    const outsideDir = path.join(dir, "outside");
    const agentDir = path.join(dir, "agent");
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });

    const outsideFile = path.join(outsideDir, "secret.m4a");
    fs.writeFileSync(outsideFile, M4A_FIXTURE);
    const symlinkFile = path.join(inputsDir, "sym.m4a");
    fs.symlinkSync(outsideFile, symlinkFile);
    const validFile = path.join(inputsDir, "ok.m4a");
    fs.writeFileSync(validFile, M4A_FIXTURE);

    const skips: string[] = [];
    const resolved = resolvePiPatchMediaAttachments({
      expectedInputsDir: inputsDir,
      support: { audio: true, video: true },
      onSkip: (r) => skips.push(r),
      attachments: [
        { id: "a_out", name: "outside.m4a", mimeType: "audio/mp4", path: outsideFile, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE) },
        { id: "a_sym", name: "sym.m4a", mimeType: "audio/mp4", path: symlinkFile, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE) },
        { id: "a_bad_sha", name: "bad.m4a", mimeType: "audio/mp4", path: validFile, size: M4A_FIXTURE.length, sha256: "0".repeat(64) },
        { id: "a_ok", name: "ok.m4a", mimeType: "audio/mp4", path: validFile, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE) },
      ],
    });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.name).toBe("ok.m4a");
    expect(skips.some((s) => s.includes("outside authorized"))).toBe(true);
    expect(skips.some((s) => s.includes("symlinks"))).toBe(true);
    expect(skips.some((s) => s.includes("digest mismatch"))).toBe(true);

    // If the file is tampered AFTER registration, the extension refuses to read/inject it.
    const session = createPiNativeMediaPatchSession({ agentDir, modelId: "google-ai-ultra/gemini-4-neon", inputsDir })!;
    session.registerTurnMedia("check tamper", [
      { id: "a_ok", name: "ok.m4a", mimeType: "audio/mp4", path: validFile, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE) },
    ]);
    fs.writeFileSync(validFile, Buffer.alloc(M4A_FIXTURE.length, 0xff));
    const ext = await loadGeneratedExtension(session.extensionPath, session.manifestPath);
    const payload = { input: [{ type: "user_input", content: [{ type: "text", text: "check tamper" }] }] };
    const out = ext.emitBeforeProviderRequest(payload, {
      provider: "google-ai-ultra",
      id: "gemini-4-neon",
      api: "google-interactions",
    });
    expect(out).toBe(payload);
  });
});

describe("connectPi integration with isolated native media patch", () => {
  it("loads patch extension and writes manifest for google-ai-ultra, skips completely for anthropic, and auto-defers on native RPC support", async () => {
    const dir = useTempDir("kulo-pi-connect-patch-");
    const stateDir = path.join(dir, "state");
    const inputsDir = path.join(dir, "inputs");
    fs.mkdirSync(inputsDir, { recursive: true });
    const audioPath = path.join(inputsDir, "voice.m4a");
    fs.writeFileSync(audioPath, M4A_FIXTURE);
    const att: ExternalAgentInputAttachment = {
      id: "att_1", name: "voice.m4a", mimeType: "audio/mp4", path: audioPath, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE),
    };

    // Case 1: Supported model (`google-ai-ultra/gemini-4-neon`) mounts patch extension and registers manifest.
    let manifestAtPrompt: unknown;
    let capturedPromptMessage = "";
    const mock1 = createMockPiPipe((cmd, emit) => {
      if (cmd.type === "get_state") {
        emit({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId: "s-1", model: { provider: "google-ai-ultra", id: "gemini-4-neon" } } });
      } else if (cmd.type === "prompt") {
        capturedPromptMessage = String(cmd.message ?? "");
        const mPath = mock1.capturedSpecs[0]?.env?.[PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV];
        if (mPath && fs.existsSync(mPath)) manifestAtPrompt = JSON.parse(fs.readFileSync(mPath, "utf8"));
        emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
        emit({ type: "agent_settled", aborted: false });
      }
    });
    const res1 = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: "/usr/local/bin/pi",
      cwd: dir,
      readOnly: true,
      noLocalClient: true,
      prompt: "Listen closely",
      modelId: "google-ai-ultra/gemini-4-neon",
      attachments: [att],
      inputsDir,
      timeoutMs: 10_000,
      servers: [],
      pipe: mock1.pipeFactory,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, false, { stateDir, homeDir: dir });
    extraCleanups.push(() => res1.driver.cleanup());

    expect(mock1.capturedSpecs[0]!.args).toContain("-e");
    const extFlagIdx = mock1.capturedSpecs[0]!.args.indexOf("-e");
    expect(mock1.capturedSpecs[0]!.args[extFlagIdx + 1]).toMatch(/kulo-native-media-patch\.mjs$/);
    expect(capturedPromptMessage).toBe("Listen closely");
    expect(manifestAtPrompt).toMatchObject({
      version: 1,
      entries: [{ promptLength: "Listen closely".length, items: [{ kind: "audio", mimeType: "audio/mp4" }] }],
    });

    // Case 2: Unsupported model (`anthropic/claude-sonnet-4`) NEVER loads the patch extension.
    const mock2 = createMockPiPipe((cmd, emit) => {
      if (cmd.type === "get_state") {
        emit({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId: "s-2", model: { provider: "anthropic", id: "claude-sonnet-4" } } });
      } else if (cmd.type === "prompt") {
        emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
        emit({ type: "agent_settled", aborted: false });
      }
    });
    const res2 = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: "/usr/local/bin/pi",
      cwd: dir,
      readOnly: true,
      noLocalClient: true,
      prompt: "Listen closely",
      modelId: "anthropic/claude-sonnet-4",
      attachments: [att],
      inputsDir,
      timeoutMs: 10_000,
      servers: [],
      pipe: mock2.pipeFactory,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, false, { stateDir, homeDir: dir });
    extraCleanups.push(() => res2.driver.cleanup());

    expect(mock2.capturedSpecs[0]!.args.some((a) => a.includes("kulo-native-media-patch"))).toBe(false);
    expect(mock2.capturedSpecs[0]!.env?.[PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV]).toBeUndefined();

    // Case 3: Future Pi advertising native audio support auto-disables the patch manifest.
    let manifestExistsWhenNative = false;
    const mock3 = createMockPiPipe((cmd, emit) => {
      if (cmd.type === "get_state") {
        emit({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId: "s-3", capabilities: { audio: true }, model: { provider: "google-ai-ultra", id: "gemini-4-neon" } } });
      } else if (cmd.type === "prompt") {
        const mPath = mock3.capturedSpecs[0]?.env?.[PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV];
        manifestExistsWhenNative = Boolean(mPath && fs.existsSync(mPath));
        emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
        emit({ type: "agent_settled", aborted: false });
      }
    });
    const res3 = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: "/usr/local/bin/pi",
      cwd: dir,
      readOnly: true,
      noLocalClient: true,
      prompt: "Native future pi",
      modelId: "google-ai-ultra/gemini-4-neon",
      attachments: [att],
      inputsDir,
      timeoutMs: 10_000,
      servers: [],
      pipe: mock3.pipeFactory,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, false, { stateDir, homeDir: dir });
    extraCleanups.push(() => res3.driver.cleanup());
    expect(manifestExistsWhenNative).toBe(false);
  });
});

describe("Hub Main Brain Pi native audio & video routing", () => {
  it("labels native video attachments accurately in main-brain attachment prompt context", () => {
    const dir = useTempDir("kulo-pi-ctx-");
    const uploads = new KuloUploadStore(dir);
    const vid = uploads.saveUpload({ name: "demo.mp4", mimeType: "video/mp4", bytes: MP4_FIXTURE });
    const ctx = buildMainBrainAttachmentPromptContext({
      uploads,
      attachmentIds: [vid.id],
      materializedImageIds: new Set([vid.id]),
      materializedAttachments: [
        { id: vid.id, name: vid.name, mimeType: "video/mp4", path: path.join(dir, "demo.mp4"), size: vid.size },
      ],
    });
    expect(ctx).toContain("视频 · 已附带原生视频输入");
    expect(ctx).not.toContain("已回退为");
  });

  it("skips blocking ASR and materializes raw audio & video for Pi google-ai-ultra, while preserving ASR fallback for Pi Claude", async () => {
    const asrCalls: string[] = [];
    const dispatchedRuns: Array<{ modelId?: string; prompt: string; attachments?: ExternalAgentInputAttachment[] }> = [];

    const fixture = await createHubFixture({
      enableLocalEnv: true,
      hubInit: {
        voiceAsr: {
          transcribe: async () => {
            asrCalls.push("transcribed");
            return "mock transcript";
          },
          status: () => ({ state: "ready", available: true }),
          prepare: async () => {},
          close: () => {},
        },
      },
    });
    extraCleanups.push(() => fixture.close());

    const localEnvId = fixture.hub.envManager.localEnvId;
    const piClientId = `pi:${localEnvId}`;

    await fixture.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSettingsDoc);
      doc.externalClients = {
        ...(doc.externalClients ?? {}),
        [piClientId]: {
          id: piClientId,
          kind: "pi",
          envId: localEnvId,
          executable: "/usr/local/bin/pi",
          version: "1.12.0",
          verifiedAt: Date.now(),
          updatedAt: Date.now(),
          capabilityHints: PI_CAPABILITY_HINTS,
          capabilities: { resume: true, cancel: true, models: true, permissions: false, collaboration: true, mainBrain: true, terminalEvidence: "none" },
          models: [
            { id: "google-ai-ultra/gemini-4-neon", name: "Gemini 4 Neon", isDefault: true },
            { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4" },
          ],
        },
      };
      doc.model = {
        ...doc.model,
        mainBrain: {
          provider: "acp:pi",
          clientId: piClientId,
          modelId: "google-ai-ultra/gemini-4-neon",
          thinkingLevel: "low",
          posture: "isolated_brain",
        },
      };
      doc.revisions.model += 1;
      doc.revisions.roles += 1;
    }, BG);
    const snap = await fixture.hub.harness.snapshot(KuloSettingsDoc, BG);
    await fixture.hub._applyLiveSettings(snap!, BG);

    const voiceSnap = await fixture.hub.voice.snapshot();
    await fixture.hub.voice.configure({ expectedRevision: voiceSnap.revision, asr: { enabled: true } });

    // Stub envManager.requestExternalAgent so we capture exact materialized attachments & prompt.
    const origReq = fixture.hub.envManager.requestExternalAgent.bind(fixture.hub.envManager);
    fixture.hub.envManager.requestExternalAgent = (async (envId, req) => {
      if (req.operation === "run") {
        dispatchedRuns.push({ modelId: req.modelId, prompt: req.prompt, attachments: req.attachments });
        return {
          type: "run",
          run: {
            id: req.requestId,
            taskId: req.taskId,
            runEpoch: req.runEpoch,
            kind: req.binding.kind,
            state: "completed",
            text: "ok",
            events: [{ sequence: 1, at: Date.now(), type: "message", text: "ok" }],
            permissions: [],
            nextSequence: 2,
            sessionId: "pi-sess-1",
          },
        };
      }
      return origReq(envId, req);
    }) as typeof fixture.hub.envManager.requestExternalAgent;

    const voiceAtt = fixture.hub.uploads.saveUpload({
      name: "note.wav",
      mimeType: "audio/wav",
      bytes: WAV_FIXTURE,
      presentation: "voice",
      recordedDuration: 3,
      ownerId: localEnvId,
    });
    const videoAtt = fixture.hub.uploads.saveUpload({
      name: "clip.mp4",
      mimeType: "video/mp4",
      bytes: MP4_FIXTURE,
      ownerId: localEnvId,
    });

    await sendAndWait(fixture.hub, "听听声音也看看视频", { attachments: [voiceAtt, videoAtt] });
    await waitFor(() => dispatchedRuns.length >= 1, 5_000);

    expect(dispatchedRuns).toHaveLength(1);
    const geminiRun = dispatchedRuns[0]!;
    expect(geminiRun.modelId).toBe("google-ai-ultra/gemini-4-neon");
    expect(geminiRun.attachments?.some((a) => a.id === voiceAtt.id && a.mimeType === "audio/wav")).toBe(true);
    expect(geminiRun.attachments?.some((a) => a.id === videoAtt.id && a.mimeType === "video/mp4")).toBe(true);
    expect(geminiRun.prompt).toContain("语音消息 · 已附带原生音频输入");
    expect(geminiRun.prompt).toContain("视频 · 已附带原生视频输入");
    // Blocking ASR was skipped (no `<audio_transcript>` injected into prompt for Turn 1).
    expect(geminiRun.prompt).not.toContain("<audio_transcript");

    // The new topic inherits Kulo's own selection. Pi Claude must use ASR instead of raw media.
    await waitFor(async () => !(await fixture.hub.getTopicView("root")).live.busy, 5_000);
    const [primary] = await fixture.hub.collaboration.listAgents();
    expect(primary!.assistant?.mainBrain?.modelId).toBe("google-ai-ultra/gemini-4-neon");
    await fixture.hub.collaboration.saveAgent({
      ...primary, assistant: {
        defaultModel: "", thinkingLevel: "low",
        mainBrain: { provider: "acp:pi", clientId: piClientId, modelId: "anthropic/claude-sonnet-4", thinkingLevel: "low" },
      },
    });

    const claudeTopic = await fixture.hub.createTopic("Claude Pi Test");
    expect(claudeTopic.assistant?.mainBrain?.modelId).toBe("anthropic/claude-sonnet-4");
    const voiceAtt2 = fixture.hub.uploads.saveUpload({
      name: "note2.wav",
      mimeType: "audio/wav",
      bytes: WAV_FIXTURE,
      presentation: "voice",
      recordedDuration: 3,
      ownerId: localEnvId,
    });
    const videoAtt2 = fixture.hub.uploads.saveUpload({
      name: "clip2.mp4",
      mimeType: "video/mp4",
      bytes: MP4_FIXTURE,
      ownerId: localEnvId,
    });

    await sendAndWait(fixture.hub, "听听看", { topicId: claudeTopic.id, attachments: [voiceAtt2, videoAtt2] });
    await waitFor(() => dispatchedRuns.length >= 2, 5_000);
    expect(dispatchedRuns).toHaveLength(2);
    const claudeRun = dispatchedRuns[1]!;
    expect(claudeRun.modelId).toBe("anthropic/claude-sonnet-4");
    expect(claudeRun.attachments?.some((a) => a.mimeType.startsWith("audio/")) ?? false).toBe(false);
    expect(claudeRun.attachments?.some((a) => a.mimeType.startsWith("video/")) ?? false).toBe(false);
    expect(claudeRun.prompt).not.toContain("已附带原生音频输入");
    expect(claudeRun.prompt).not.toContain("已附带原生视频输入");
    expect(claudeRun.prompt).toContain("mock transcript");
    expect(asrCalls.length).toBeGreaterThanOrEqual(1);
  });

  const realPiBin = resolveExternalExecutable("pi");
  it.skipIf(!realPiBin)("LIVE E2E with real pi binary: injects raw audio & video over wire on Turn 1 and keeps Turn 2 history clean", async () => {
    const dir = useTempDir("kulo-pi-live-media-");
    const stateDir = path.join(dir, "state");
    const sourceAgentDir = path.join(dir, "source-pi-agent");
    const inputsDir = path.join(dir, "inputs");
    fs.mkdirSync(sourceAgentDir, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });

    const audioPath = path.join(inputsDir, "e1-a01-voice.m4a");
    const videoPath = path.join(inputsDir, "e1-v01-clip.mp4");
    fs.writeFileSync(audioPath, M4A_FIXTURE);
    fs.writeFileSync(videoPath, MP4_FIXTURE);

    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        capturedBodies.push(body);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const reply = capturedBodies.length === 1 ? "Heard audio and saw video!" : "Follow-up clean reply!";
        const chunk = {
          candidates: [{
            content: { role: "model", parts: [{ text: reply }] },
            finishReason: "STOP",
          }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.end();
      });
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
    extraCleanups.push(() => new Promise<void>((r) => mockServer.close(() => r())));
    const port = (mockServer.address() as { port: number }).port;

    fs.writeFileSync(path.join(sourceAgentDir, "models.json"), JSON.stringify({
      providers: {
        google: {
          baseUrl: `http://127.0.0.1:${port}/v1beta`,
          api: "google-generative-ai",
          apiKey: "mock-google-key",
          models: [{
            id: "gemini-4-neon",
            name: "Gemini 4 Neon",
            reasoning: false,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1048576,
            maxTokens: 65536,
          }],
        },
      },
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(sourceAgentDir, "auth.json"), JSON.stringify({
      google: { type: "api_key", key: "mock-google-key" },
    }), { mode: 0o600 });

    const controlRoot = path.join(dir, "control");
    fs.mkdirSync(controlRoot, { recursive: true });
    const pipeFactory = createExternalPipeFactory({ controlRoot, kind: "pi", trustMode: "sandboxed" });
    const runTurn = async (prompt: string, sessionId?: string, attachments?: ExternalAgentInputAttachment[]) => {
      let sid = sessionId;
      let text = "";
      let doneResolve!: (status: string) => void;
      const done = new Promise<string>((r) => { doneResolve = r; });
      const res = await connectPi({
        binding: { kind: "pi", envId: "local", executable: realPiBin! },
        executable: realPiBin!,
        cwd: dir,
        readOnly: true,
        noLocalClient: true,
        sessionId,
        prompt,
        modelId: "google/gemini-4-neon",
        attachments,
        inputsDir,
        timeoutMs: 25_000,
        servers: [],
        pipe: pipeFactory,
        event: (t, m) => { if (t === "message") text += m; },
        session: (s) => { sid = s; },
        submitted: () => {},
        complete: (state, err) => { doneResolve(err ? `${state}:${err}` : state); },
        permission: async () => "",
      }, false, { stateDir, homeDir: dir, sourceAgentDir });
      extraCleanups.push(() => res.driver.cleanup());
      const status = await done;
      await res.driver.cleanup();
      return { sid, text, status };
    };

    const t1 = await runTurn("Turn 1 audio and video", undefined, [
      { id: "a1", name: "voice.m4a", mimeType: "audio/mp4", path: audioPath, size: M4A_FIXTURE.length, sha256: sha256(M4A_FIXTURE) },
      { id: "v1", name: "clip.mp4", mimeType: "video/mp4", path: videoPath, size: MP4_FIXTURE.length, sha256: sha256(MP4_FIXTURE) },
    ]);
    expect(t1.status).toBe("completed");
    expect(t1.text).toContain("Heard audio and saw video!");
    expect(t1.sid).toBeTruthy();

    const t2 = await runTurn("Turn 2 plain follow-up", t1.sid, undefined);
    expect(t2.status).toBe("completed");
    expect(t2.text).toContain("Follow-up clean reply!");

    expect(capturedBodies).toHaveLength(2);
    const turn1Contents = capturedBodies[0]!.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const turn1UserParts = turn1Contents.find((c) => c.role === "user")!.parts;
    expect(turn1UserParts.some((p) => (p.inlineData as { mimeType?: string; data?: string } | undefined)?.mimeType === "audio/mp4"
      && (p.inlineData as { data?: string }).data === M4A_FIXTURE.toString("base64"))).toBe(true);
    expect(turn1UserParts.some((p) => (p.inlineData as { mimeType?: string; data?: string } | undefined)?.mimeType === "video/mp4"
      && (p.inlineData as { data?: string }).data === MP4_FIXTURE.toString("base64"))).toBe(true);

    // Turn 2 resumes the session with zero leftover markers and zero re-injected Turn 1 media bytes.
    const turn2Json = JSON.stringify(capturedBodies[1]);
    expect(turn2Json).not.toContain("kulo-pi-media");
    expect(turn2Json).not.toContain(M4A_FIXTURE.toString("base64"));
    expect(turn2Json).not.toContain(MP4_FIXTURE.toString("base64"));
  }, 30_000);
});
