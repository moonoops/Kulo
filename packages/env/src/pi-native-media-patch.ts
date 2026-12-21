import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as P from "@kulo/protocol";
import * as R from "./external-agent-rpc.js";
import { canonicalExecutionPath } from "./isolation.js";
import { isWithinCanonicalDir } from "./platform-fs.js";

/**
 * Isolated workaround patch for Pi CLI (`--mode rpc`) lacking native audio/video
 * attachment fields on `prompt` / `steer` RPC commands.
 *
 * Design goals:
 * 1. Self-contained: all model allow-lists, manifest management, wire-format injection,
 *    and the ephemeral Pi extension live in this module. When Pi adds native RPC
 *    audio/video support, remove this file and its narrow call sites.
 * 2. Strictly scoped: activates ONLY for `kind === "pi"` AND explicitly audio/video-capable
 *    models (e.g. `google-ai-ultra/gemini-*`, `google/gemini-*`, `google-vertex/gemini-*`).
 *    Non-Pi clients and other Pi models (Claude, GPT-5, DeepSeek, Grok, etc.) are untouched.
 * 3. Zero session pollution: binds media to user turns via sanitized prompt SHA-256 + length
 *    instead of inserting marker comments into Pi's persisted `.jsonl` session history.
 * 4. Escape hatch & auto-defer: set `KULO_DISABLE_PI_MEDIA_PATCH=1` to disable completely,
 *    or auto-disable when a future Pi `get_state` response advertises native media RPC support.
 */

export const PI_NATIVE_MEDIA_PATCH_DISABLE_ENV = "KULO_DISABLE_PI_MEDIA_PATCH";
export const PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV = "KULO_PI_MEDIA_PATCH_MANIFEST";
export const PI_NATIVE_MEDIA_MAX_FILE_BYTES = 15 * 1024 * 1024;
export const PI_NATIVE_MEDIA_MAX_TOTAL_BYTES = 15 * 1024 * 1024;
export const PI_NATIVE_MEDIA_MAX_AUDIO_COUNT = 2;
export const PI_NATIVE_MEDIA_MAX_VIDEO_COUNT = 2;
export const PI_NATIVE_MEDIA_MAX_FILES = 4;

const PI_VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/mpeg",
  "video/3gpp",
]);

const NON_CHAT_MODEL_RE = /(?:^|-)(?:imagen|veo|embedding|tts|transcribe|image|genie)(?:-|$)/i;
const GEMINI_CHAT_MODEL_RE = /^gemini-/i;
const OPENAI_AUDIO_MODEL_RE = /^(?:gpt-4o-.*audio|gpt-audio)/i;
const GOOGLE_NATIVE_PROVIDERS = new Set([
  "google-ai-ultra",
  "google",
  "google-vertex",
  "google-gemini-cli",
  "google-antigravity",
]);

const OPENAI_DIRECT_AUDIO_MIMES = new Set(["audio/wav", "audio/mpeg"]);
const OPENROUTER_AUDIO_MIMES = new Set([
  "audio/wav", "audio/mpeg", "audio/mp4", "audio/aac",
  "audio/ogg", "audio/flac", "audio/aiff", "audio/webm",
]);
const OPENROUTER_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime", "video/mpeg"]);

export interface PiNativeMediaSupport {
  readonly audio: boolean;
  readonly video: boolean;
  readonly audioMimeTypes?: ReadonlySet<string>;
  readonly videoMimeTypes?: ReadonlySet<string>;
}

export interface PiNativeMediaItem {
  readonly kind: "audio" | "video";
  readonly name: string;
  readonly mimeType: string;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface PiNativeMediaManifestEntry {
  readonly promptSha256: string;
  readonly promptLength: number;
  readonly items: readonly PiNativeMediaItem[];
}

export interface PiNativeMediaManifest {
  readonly version: 1;
  readonly entries: readonly PiNativeMediaManifestEntry[];
}

export interface PiNativeMediaPatchSession {
  readonly extensionPath: string;
  readonly manifestPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly support: PiNativeMediaSupport;
  registerTurnMedia(promptText: string, attachments?: readonly P.ExternalAgentInputAttachment[]): PiNativeMediaItem[];
  disable(): void;
}

export type MainBrainEffectiveCapabilityHints = P.AgentCapabilityHints & {
  videoInput?: boolean;
  audioMimeTypes?: ReadonlySet<string>;
  videoMimeTypes?: ReadonlySet<string>;
};

const NO_MEDIA_SUPPORT: PiNativeMediaSupport = Object.freeze({ audio: false, video: false });

export function isPiNativeMediaPatchEnabled(): boolean {
  return process.env[PI_NATIVE_MEDIA_PATCH_DISABLE_ENV] !== "1";
}

export function sanitizePiSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

export function normalizePiAudioMimeType(raw?: string): string | undefined {
  return P.normalizeExternalAudioMimeType(raw);
}

export function normalizePiVideoMimeType(raw?: string): string | undefined {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase().split(";")[0]?.trim() ?? "" : "";
  return PI_VIDEO_MIME_TYPES.has(clean) ? clean : undefined;
}

function splitPiProviderAndModel(rawModelId: string | undefined): { provider: string; model: string } | undefined {
  const trimmed = rawModelId?.trim() ?? "";
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slash).trim().toLowerCase();
  const model = trimmed.slice(slash + 1).trim();
  return provider && model ? { provider, model } : undefined;
}

/**
 * Strictly conservative per-model modality check for the Pi native media patch.
 * Never activates for Anthropic, DeepSeek, Grok, Codex, or ordinary text/vision-only models.
 */
export function resolvePiModelNativeMediaSupport(modelId: string | undefined): PiNativeMediaSupport {
  if (!isPiNativeMediaPatchEnabled()) return NO_MEDIA_SUPPORT;
  const parsed = splitPiProviderAndModel(modelId);
  if (!parsed) return NO_MEDIA_SUPPORT;
  const { provider, model } = parsed;
  if (GOOGLE_NATIVE_PROVIDERS.has(provider)) {
    const bare = model.replace(/^models\//i, "");
    if (GEMINI_CHAT_MODEL_RE.test(bare) && !NON_CHAT_MODEL_RE.test(bare)) {
      return { audio: true, video: true };
    }
    return NO_MEDIA_SUPPORT;
  }
  if (provider === "openrouter") {
    const lower = model.toLowerCase();
    if (lower.startsWith("google/gemini-") && !NON_CHAT_MODEL_RE.test(lower.slice("google/".length))) {
      return { audio: true, video: true, audioMimeTypes: OPENROUTER_AUDIO_MIMES, videoMimeTypes: OPENROUTER_VIDEO_MIMES };
    }
    return NO_MEDIA_SUPPORT;
  }
  if (provider === "openai" && OPENAI_AUDIO_MODEL_RE.test(model)) {
    return { audio: true, video: false, audioMimeTypes: OPENAI_DIRECT_AUDIO_MIMES };
  }
  return NO_MEDIA_SUPPORT;
}

/**
 * Augments effective runtime capability hints for Hub materialization without mutating
 * persisted `ExternalClientConnection.capabilityHints` or affecting non-Pi clients.
 */
export function applyPiNativeMediaPatchCapabilities(
  kind: P.ExternalAgentKind,
  modelId: string | undefined,
  base?: P.AgentCapabilityHints,
): MainBrainEffectiveCapabilityHints | undefined {
  if (kind !== "pi") return base;
  const support = resolvePiModelNativeMediaSupport(modelId);
  if (!support.audio && !support.video) return base;
  return {
    ...(base ?? {}),
    ...(support.audio ? { audioInput: true } : {}),
    ...(support.video ? { videoInput: true } : {}),
    ...(support.audioMimeTypes ? { audioMimeTypes: support.audioMimeTypes } : {}),
    ...(support.videoMimeTypes ? { videoMimeTypes: support.videoMimeTypes } : {}),
  };
}

/**
 * Checks whether a Pi main-brain model can natively accept a given audio/video upload record.
 */
export function canPiModelHandleNativeMedia(
  kind: P.ExternalAgentKind,
  modelId: string | undefined,
  record: { kind: string; mimeType: string; size: number },
): boolean {
  if (kind !== "pi") return false;
  if (!Number.isFinite(record.size) || record.size <= 0 || record.size > PI_NATIVE_MEDIA_MAX_FILE_BYTES) return false;
  const support = resolvePiModelNativeMediaSupport(modelId);
  if (record.kind === "audio") {
    const mime = normalizePiAudioMimeType(record.mimeType);
    return support.audio && Boolean(mime) && (!support.audioMimeTypes || support.audioMimeTypes.has(mime!));
  }
  if (record.kind === "video") {
    const mime = normalizePiVideoMimeType(record.mimeType);
    return support.video && Boolean(mime) && (!support.videoMimeTypes || support.videoMimeTypes.has(mime!));
  }
  return false;
}

/**
 * Auto-defer detection: if a future Pi version advertises native RPC audio/video support in
 * `get_state`, the patch disables itself so requests are never double-injected.
 */
export function hasPiNativeRpcMediaSupport(stateData: R.RpcValue): boolean {
  const caps = R.asObj(stateData.capabilities);
  const rpcCaps = R.asObj(stateData.rpcCapabilities);
  const promptCaps = R.asObj(stateData.promptCapabilities);
  return caps.audio === true || caps.media === true
    || rpcCaps.audio === true || rpcCaps.media === true
    || promptCaps.audio === true;
}

function hasSymlinkUnderRoot(rawPath: string, expectedDir: string): boolean {
  const root = path.resolve(expectedDir);
  const rel = R.relUnder(root, path.resolve(rawPath));
  if (!rel) return false;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    if (R.tryOr(() => fs.lstatSync(cur).isSymbolicLink(), true)) return true;
  }
  return false;
}

/**
 * Safely resolves audio/video attachments inside `expectedInputsDir` with the same
 * canonical containment, symlink rejection, O_NOFOLLOW, size and SHA-256 checks used for images.
 */
export function resolvePiPatchMediaAttachments(opts: {
  attachments?: readonly P.ExternalAgentInputAttachment[];
  expectedInputsDir?: string;
  overlapsProtected?: (canonicalPath: string) => boolean;
  support: PiNativeMediaSupport;
  onSkip?: (reason: string) => void;
}): PiNativeMediaItem[] {
  const { attachments, expectedInputsDir: dir, overlapsProtected, support, onSkip } = opts;
  if (!attachments?.length || (!support.audio && !support.video) || !dir || !fs.existsSync(dir)) return [];
  const root = R.tryOr(() => canonicalExecutionPath(dir), "");
  if (!root || path.relative(dir, root)) {
    onSkip?.("Skipped media: task inputs directory changed");
    return [];
  }

  const out: PiNativeMediaItem[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let audioCount = 0;
  let videoCount = 0;

  for (const item of attachments) {
    const rawAudioMime = support.audio ? normalizePiAudioMimeType(item.mimeType) : undefined;
    const audioMime = rawAudioMime && (!support.audioMimeTypes || support.audioMimeTypes.has(rawAudioMime)) ? rawAudioMime : undefined;
    const rawVideoMime = !audioMime && support.video ? normalizePiVideoMimeType(item.mimeType) : undefined;
    const videoMime = rawVideoMime && (!support.videoMimeTypes || support.videoMimeTypes.has(rawVideoMime)) ? rawVideoMime : undefined;
    const kind: "audio" | "video" | undefined = audioMime ? "audio" : videoMime ? "video" : undefined;
    const mimeType = audioMime ?? videoMime;
    if (!kind || !mimeType) continue;

    if (out.length >= PI_NATIVE_MEDIA_MAX_FILES) {
      onSkip?.(`Skipped ${kind} "${item.name}": max ${PI_NATIVE_MEDIA_MAX_FILES} inline media files`);
      continue;
    }
    if (kind === "audio" && audioCount >= PI_NATIVE_MEDIA_MAX_AUDIO_COUNT) {
      onSkip?.(`Skipped audio "${item.name}": max ${PI_NATIVE_MEDIA_MAX_AUDIO_COUNT} inline audios`);
      continue;
    }
    if (kind === "video" && videoCount >= PI_NATIVE_MEDIA_MAX_VIDEO_COUNT) {
      onSkip?.(`Skipped video "${item.name}": max ${PI_NATIVE_MEDIA_MAX_VIDEO_COUNT} inline videos`);
      continue;
    }
    if (!path.isAbsolute(item.path) || R.CTRL_RE.test(item.path)) {
      onSkip?.(`Skipped ${kind} "${item.name}": invalid path`);
      continue;
    }
    const canon = R.tryOr(() => {
      const st0 = fs.lstatSync(item.path);
      return !st0.isFile() || st0.isSymbolicLink() || hasSymlinkUnderRoot(item.path, dir) ? null : canonicalExecutionPath(item.path);
    }, undefined);
    if (canon === undefined) {
      onSkip?.(`Skipped ${kind} "${item.name}": file unavailable`);
      continue;
    }
    if (canon === null) {
      onSkip?.(`Skipped ${kind} "${item.name}": symlinks or non-files disallowed`);
      continue;
    }
    if (!isWithinCanonicalDir(canon, root) || overlapsProtected?.(canon)) {
      onSkip?.(`Skipped ${kind} "${item.name}": outside authorized task inputs`);
      continue;
    }
    if (seen.has(canon)) continue;

    let fd: number | undefined;
    try {
      fd = fs.openSync(canon, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= 0) {
        onSkip?.(`Skipped ${kind} "${item.name}": empty or non-file`);
        continue;
      }
      if (item.size !== undefined && st.size !== item.size) {
        onSkip?.(`Skipped ${kind} "${item.name}": size mismatch`);
        continue;
      }
      if (st.size > PI_NATIVE_MEDIA_MAX_FILE_BYTES || totalBytes + st.size > PI_NATIVE_MEDIA_MAX_TOTAL_BYTES) {
        onSkip?.(`Skipped ${kind} "${item.name}": exceeds byte budget`);
        continue;
      }
      const buf = fs.readFileSync(fd);
      if (buf.length !== st.size) {
        onSkip?.(`Skipped ${kind} "${item.name}": truncated read`);
        continue;
      }
      const digest = R.sha256(buf);
      if (item.sha256 && digest !== item.sha256) {
        onSkip?.(`Skipped ${kind} "${item.name}": digest mismatch`);
        continue;
      }
      seen.add(canon);
      totalBytes += st.size;
      if (kind === "audio") audioCount++;
      else videoCount++;
      out.push({ kind, name: item.name, mimeType, path: canon, size: st.size, sha256: digest });
    } catch {
      onSkip?.(`Skipped ${kind} "${item.name}": unreadable`);
    } finally {
      if (fd !== undefined) R.ignore(() => fs.closeSync(fd!));
    }
  }
  return out;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Generates the self-contained ESM Pi extension loaded via `-e <path>` inside the
 * ephemeral isolated Pi runDir. Zero third-party imports (only `node:crypto` and `node:fs`).
 */
export function renderPiNativeMediaPatchExtensionSource(): string {
  return `import { createHash } from "node:crypto";
import fs from "node:fs";

const MANIFEST_ENV = ${JSON.stringify(PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV)};
const NON_CHAT_RE = /(?:^|-)(?:imagen|veo|embedding|tts|transcribe|image|genie)(?:-|$)/i;
const GEMINI_RE = /^gemini-/i;
const OPENAI_AUDIO_RE = /^(?:gpt-4o-.*audio|gpt-audio)/i;
const GOOGLE_PROVIDERS = new Set(["google-ai-ultra", "google", "google-vertex", "google-gemini-cli", "google-antigravity"]);
const OPENROUTER_AUDIO_FORMATS = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a",
  "audio/m4a": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac",
  "audio/aiff": "aiff", "audio/webm": "webm",
};
const OPENAI_DIRECT_AUDIO_FORMATS = { "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp3": "mp3" };
const OPENROUTER_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime", "video/mpeg"]);

function sanitizeSurrogates(text) {
  return text.replace(/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g, "");
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function isOpenRouterBaseUrl(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl) return false;
  try {
    const h = new URL(baseUrl).hostname.toLowerCase();
    return h === "openrouter.ai" || h.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

function modelSupport(model) {
  if (!model || typeof model !== "object") return { audio: false, video: false };
  const provider = typeof model.provider === "string" ? model.provider.trim().toLowerCase() : "";
  const id = typeof model.id === "string" ? model.id.trim() : "";
  if (!provider || !id) return { audio: false, video: false };
  if (GOOGLE_PROVIDERS.has(provider)) {
    const bare = id.replace(/^models\\//i, "");
    if (GEMINI_RE.test(bare) && !NON_CHAT_RE.test(bare)) return { audio: true, video: true };
    return { audio: false, video: false };
  }
  if (provider === "openrouter" || isOpenRouterBaseUrl(model.baseUrl)) {
    const lower = id.toLowerCase();
    if (lower.startsWith("google/gemini-") && !NON_CHAT_RE.test(lower.slice("google/".length))) {
      return { audio: true, video: true };
    }
    return { audio: false, video: false };
  }
  if (provider === "openai" && OPENAI_AUDIO_RE.test(id)) return { audio: true, video: false };
  return { audio: false, video: false };
}

function matchesEntryText(rawText, entry) {
  if (typeof rawText !== "string" || !entry || typeof entry.promptLength !== "number" || typeof entry.promptSha256 !== "string") {
    return false;
  }
  const clean = sanitizeSurrogates(rawText);
  if (entry.promptLength === 0) return clean.length === 0;
  if (clean.length < entry.promptLength) return false;
  if (clean.length > entry.promptLength && clean.slice(entry.promptLength, entry.promptLength + 2) !== "\\n\\n") {
    return false;
  }
  return sha256Hex(clean.slice(0, entry.promptLength)) === entry.promptSha256;
}

function buildWirePart(api, model, item, b64) {
  if (api === "google-interactions") {
    return { type: item.kind, mime_type: item.mimeType, data: b64 };
  }
  if (api === "google-generative-ai" || api === "google-vertex") {
    return { inlineData: { mimeType: item.mimeType, data: b64 } };
  }
  if (api === "openai-completions") {
    const provider = typeof model.provider === "string" ? model.provider.trim().toLowerCase() : "";
    const openRouter = provider === "openrouter" || isOpenRouterBaseUrl(model.baseUrl);
    if (item.kind === "audio") {
      const format = openRouter ? OPENROUTER_AUDIO_FORMATS[item.mimeType] : OPENAI_DIRECT_AUDIO_FORMATS[item.mimeType];
      if (!format) return null;
      return { type: "input_audio", input_audio: { data: b64, format } };
    }
    if (item.kind === "video" && openRouter && OPENROUTER_VIDEO_MIMES.has(item.mimeType)) {
      return { type: "video_url", video_url: { url: "data:" + item.mimeType + ";base64," + b64 } };
    }
  }
  return null;
}

export default function kuloPiNativeMediaPatch(pi) {
  const manifestPath = process.env[MANIFEST_ENV];
  if (!manifestPath) return;

  let cachedManifestSig = "";
  let cachedManifest = null;
  const mediaCache = new Map();

  function loadManifest() {
    let st;
    try { st = fs.statSync(manifestPath); } catch { return null; }
    if (!st.isFile() || st.size <= 0) return null;
    const sig = st.mtimeMs + ":" + st.size;
    if (sig === cachedManifestSig) return cachedManifest;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) {
        cachedManifestSig = sig;
        cachedManifest = parsed;
        return parsed;
      }
    } catch { /* ignore */ }
    return null;
  }

  function readVerifiedBase64(item) {
    const key = item.path + "\\0" + item.sha256;
    const hit = mediaCache.get(key);
    if (hit !== undefined) return hit;
    let fd;
    try {
      const lst = fs.lstatSync(item.path);
      if (!lst.isFile() || lst.isSymbolicLink()) return null;
      fd = fs.openSync(item.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size !== item.size) return null;
      const buf = fs.readFileSync(fd);
      if (buf.length !== item.size || sha256Hex(buf) !== item.sha256) return null;
      const b64 = buf.toString("base64");
      mediaCache.set(key, b64);
      if (mediaCache.size > 16) {
        const oldest = mediaCache.keys().next().value;
        if (oldest !== undefined) mediaCache.delete(oldest);
      }
      return b64;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  pi.on("before_provider_request", (event, ctx) => {
    try {
      const manifest = loadManifest();
      if (!manifest || !manifest.entries.length) return undefined;
      const model = ctx && ctx.model;
      const api = model && typeof model.api === "string" ? model.api : "";
      const support = modelSupport(model);
      if (!api || (!support.audio && !support.video)) return undefined;
      const payload = event && event.payload;
      if (!payload || typeof payload !== "object") return undefined;

      const entries = manifest.entries;
      const usedEntryIndexes = new Set();

      function matchAndBuildParts(texts) {
        for (let ei = entries.length - 1; ei >= 0; ei--) {
          if (usedEntryIndexes.has(ei)) continue;
          const entry = entries[ei];
          if (!texts.some((t) => matchesEntryText(t, entry))) continue;
          usedEntryIndexes.add(ei);
          const parts = [];
          for (const item of entry.items || []) {
            if (item.kind === "audio" && !support.audio) continue;
            if (item.kind === "video" && !support.video) continue;
            const b64 = readVerifiedBase64(item);
            if (!b64) continue;
            const wire = buildWirePart(api, model, item, b64);
            if (wire) parts.push(wire);
          }
          return parts;
        }
        return [];
      }

      if (api === "google-interactions" && Array.isArray(payload.input)) {
        let changed = false;
        const nextInput = payload.input.slice();
        for (let i = nextInput.length - 1; i >= 0; i--) {
          const step = nextInput[i];
          if (!step || step.type !== "user_input" || !Array.isArray(step.content)) continue;
          const texts = step.content.filter((c) => c && c.type === "text" && typeof c.text === "string").map((c) => c.text);
          const parts = matchAndBuildParts(texts);
          if (parts.length) {
            nextInput[i] = { ...step, content: [...step.content, ...parts] };
            changed = true;
          }
        }
        return changed ? { ...payload, input: nextInput } : undefined;
      }

      if ((api === "google-generative-ai" || api === "google-vertex") && Array.isArray(payload.contents)) {
        let changed = false;
        const nextContents = payload.contents.slice();
        for (let i = nextContents.length - 1; i >= 0; i--) {
          const entry = nextContents[i];
          if (!entry || entry.role !== "user" || !Array.isArray(entry.parts)) continue;
          const texts = entry.parts.filter((p) => p && typeof p.text === "string").map((p) => p.text);
          const parts = matchAndBuildParts(texts);
          if (parts.length) {
            nextContents[i] = { ...entry, parts: [...entry.parts, ...parts] };
            changed = true;
          }
        }
        return changed ? { ...payload, contents: nextContents } : undefined;
      }

      if (api === "openai-completions" && Array.isArray(payload.messages)) {
        let changed = false;
        const nextMessages = payload.messages.slice();
        for (let i = nextMessages.length - 1; i >= 0; i--) {
          const msg = nextMessages[i];
          if (!msg || msg.role !== "user") continue;
          const texts = typeof msg.content === "string"
            ? [msg.content]
            : Array.isArray(msg.content)
              ? msg.content.filter((c) => c && c.type === "text" && typeof c.text === "string").map((c) => c.text)
              : [];
          const parts = matchAndBuildParts(texts);
          if (parts.length) {
            const baseContent = typeof msg.content === "string"
              ? [{ type: "text", text: msg.content }]
              : Array.isArray(msg.content) ? msg.content : [];
            nextMessages[i] = { ...msg, content: [...baseContent, ...parts] };
            changed = true;
          }
        }
        return changed ? { ...payload, messages: nextMessages } : undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  });
}
`;
}

/**
 * Creates a per-run isolated Pi native media patch session inside `agentDir`.
 * Returns `undefined` if the patch is disabled or the selected Pi model does not support
 * native audio/video — ensuring zero overhead and zero side effects for all other models.
 */
export function createPiNativeMediaPatchSession(opts: {
  agentDir: string;
  modelId: string | undefined;
  inputsDir?: string;
  overlapsProtected?: (canonicalPath: string) => boolean;
  onSkip?: (reason: string) => void;
}): PiNativeMediaPatchSession | undefined {
  const support = resolvePiModelNativeMediaSupport(opts.modelId);
  if (!support.audio && !support.video) return undefined;

  const extensionPath = path.join(opts.agentDir, "kulo-native-media-patch.mjs");
  const manifestPath = path.join(opts.agentDir, "kulo-native-media-manifest.json");
  fs.writeFileSync(extensionPath, renderPiNativeMediaPatchExtensionSource(), { mode: 0o600 });

  const entries: PiNativeMediaManifestEntry[] = [];
  let disabled = false;

  return {
    extensionPath,
    manifestPath,
    env: { [PI_NATIVE_MEDIA_PATCH_MANIFEST_ENV]: manifestPath },
    support,
    registerTurnMedia(promptText: string, attachments?: readonly P.ExternalAgentInputAttachment[]): PiNativeMediaItem[] {
      if (disabled || !attachments?.length) return [];
      const items = resolvePiPatchMediaAttachments({
        attachments,
        expectedInputsDir: opts.inputsDir,
        overlapsProtected: opts.overlapsProtected,
        support,
        onSkip: opts.onSkip,
      });
      if (!items.length) return [];
      const cleanPrompt = sanitizePiSurrogates(promptText);
      const promptSha256 = createHash("sha256").update(cleanPrompt).digest("hex");
      entries.push({ promptSha256, promptLength: cleanPrompt.length, items });
      const manifest: PiNativeMediaManifest = { version: 1, entries };
      writeJsonAtomic(manifestPath, manifest);
      return items;
    },
    disable() {
      disabled = true;
      entries.length = 0;
      try { fs.rmSync(manifestPath, { force: true }); } catch { /* ignore */ }
    },
  };
}
