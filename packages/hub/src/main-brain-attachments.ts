import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import {
  normalizePiVideoMimeType, PI_NATIVE_MEDIA_MAX_FILE_BYTES, PI_NATIVE_MEDIA_MAX_TOTAL_BYTES,
  type EnvManager, type MainBrainEffectiveCapabilityHints,
} from "@kulo/env";
import {
  isVisionImageMime, normalizeExternalAudioMimeType, type ChatAttachment, type ExternalAgentInputAttachment,
} from "@kulo/protocol";
import { EXECUTION_FILE_CHUNK_BYTES, writeExecutionFile } from "./execution-files.js";
import { MainBrainScopeError } from "./main-brain-scope.js";
import { extractVideoAudioTrack, extractVideoFallbackFrames } from "./media-transcode.js";
import {
  MAX_INLINE_TEXT_BYTES, MAX_INLINE_TEXT_CHARS, sanitizeDiskFilename, type KuloUploadStore, type StoredUploadRecord,
} from "./uploads.js";

const MAX_IMG = 4, MAX_IMG_FILE = 3 * 1024 * 1024, MAX_IMG_TOTAL = 4 * 1024 * 1024;
const MAX_ATT_CHARS = 36_000, ATT_PREFIX = "<!--kulo-attachment-context-->";
const TEXT_MIMES = new Set([
  "application/json", "application/ld+json", "application/xml", "application/javascript",
  "application/typescript", "application/x-ndjson", "application/yaml", "application/x-yaml", "application/toml", "image/svg+xml",
]);
export type MainBrainUploadReader = Pick<KuloUploadStore, "getUpload" | "readUploadBytes">;
type AttDesc = Pick<StoredUploadRecord, "id" | "name" | "kind" | "mimeType" | "size" | "width" | "height" | "duration" | "recordedDuration" | "presentation" | "transcript" | "internalOnly">;

const fmtBytes = (b: number) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
const escAttr = (v: string) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const clipText = (t: string, lim: number, dots = "...") => t.length <= lim ? t : `${t.slice(0, lim)}\n${dots} [truncated]`;
const isTextSnippet = (mime: string, buf: Buffer) => {
  if (!buf.byteLength || buf.byteLength > MAX_INLINE_TEXT_BYTES) return false;
  const base = mime.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  return (base.startsWith("text/") || TEXT_MIMES.has(base)) && !buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
};

export function selectMainBrainInlineAudioIds(uploads: Pick<KuloUploadStore, "getUpload">, attachmentIds: readonly string[]) {
  const eligibleIds: string[] = [], skipReasons = new Map<string, string>(), seen = new Set<string>();
  let total = 0;
  for (const id of attachmentIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "audio") continue;
    const { mimeType, size } = loaded.record;
    const reason = !normalizeExternalAudioMimeType(mimeType) ? `格式 ${mimeType} 不支持原生音频输入`
      : eligibleIds.length >= 2 ? "超过单轮最多 2 个原生音频上限"
      : size > 15 * 1024 * 1024 ? "单文件超过 15 MiB 原生音频上限"
      : total + size > 20 * 1024 * 1024 ? "总音频体积超过 20 MiB 上限" : undefined;
    if (reason) { skipReasons.set(id, reason); continue; }
    total += size; eligibleIds.push(id);
  }
  return { eligibleIds, skipReasons };
}

export function selectMainBrainInlineImageIds(uploads: Pick<KuloUploadStore, "getUpload">, attachmentIds: readonly string[]) {
  const eligibleIds: string[] = [], skipReasons = new Map<string, string>(), seen = new Set<string>();
  let total = 0;
  for (const id of attachmentIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "image") continue;
    const { mimeType, size } = loaded.record;
    const reason = !isVisionImageMime(mimeType) ? `格式 ${mimeType} 不支持内联视觉`
      : eligibleIds.length >= MAX_IMG ? `超过单轮最多 ${MAX_IMG} 张内联图片上限`
      : size > MAX_IMG_FILE ? "单张图片超过 3 MiB 内联上限"
      : total + size > MAX_IMG_TOTAL ? "总图片体积超过 4 MiB 内联上限" : undefined;
    if (reason) { skipReasons.set(id, reason); continue; }
    total += size; eligibleIds.push(id);
  }
  return { eligibleIds, skipReasons };
}

function extractInlineSnippets(content: UserMessage["content"] | undefined) {
  const files = new Map<string, string>(), audios: string[] = [];
  if (!Array.isArray(content)) return { files, audios };
  for (const b of content) {
    if (!b || b.type !== "text" || typeof b.text !== "string" || !b.text.startsWith(ATT_PREFIX)) continue;
    for (const m of b.text.matchAll(/<file_content name="([^"]+)">\n([\s\S]*?)\n<\/file_content>/g)) {
      const name = m[1]?.replaceAll('\\"', '"');
      if (name && m[2] !== undefined && !files.has(name)) files.set(name, m[2]);
    }
    for (const m of b.text.matchAll(/<audio_transcript>\n([\s\S]*?)\n<\/audio_transcript>/g)) if (m[1]?.trim()) audios.push(m[1].trim());
  }
  return { files, audios };
}

export function buildMainBrainAttachmentPromptContext(opts: {
  uploads?: MainBrainUploadReader; attachmentIds?: readonly string[]; fallbackAttachments?: readonly ChatAttachment[];
  modelContent?: UserMessage["content"]; materializedImageIds?: ReadonlySet<string>;
  materializedAttachments?: readonly ExternalAgentInputAttachment[]; redact?: (t: string) => string;
}): string {
  const redact = opts.redact ?? ((t: string) => t), mat = opts.materializedImageIds;
  const matAudioIds = new Set<string>(), matVideoIds = new Set<string>(), videoFrameLabels = new Map<string, string[]>(), videoHasAudio = new Set<string>();
  for (const ma of opts.materializedAttachments ?? []) {
    if (!ma.id) continue;
    const mime = ma.mimeType.toLowerCase();
    const frameMatch = /^([^:]+):frame:(.+)$/.exec(ma.id);
    if (frameMatch && mime.startsWith("image/")) {
      const list = videoFrameLabels.get(frameMatch[1]!) ?? [];
      list.push(frameMatch[2]!);
      videoFrameLabels.set(frameMatch[1]!, list);
    } else if (ma.id.endsWith(":audio") && mime.startsWith("audio/")) {
      videoHasAudio.add(ma.id.slice(0, -6));
    } else if (mime.startsWith("audio/")) {
      matAudioIds.add(ma.id);
    } else if (mime.startsWith("video/")) {
      matVideoIds.add(ma.id);
    }
  }
  const fbMap = new Map<string, ChatAttachment>(), ids: string[] = [], seen = new Set<string>();
  const addId = (id: unknown) => { if (typeof id === "string" && id.trim() && !seen.has(id)) { seen.add(id); ids.push(id); } };
  for (const id of opts.attachmentIds ?? []) addId(id);
  for (const att of opts.fallbackAttachments ?? []) if (att?.id) { fbMap.set(att.id, fbMap.get(att.id) ?? att); addId(att.id); }
  if (!ids.length) return "";

  const fbSnip = extractInlineSnippets(opts.modelContent), lines: string[] = [];
  let audioIdx = 0, budget = MAX_ATT_CHARS;
  const imgSkips = opts.uploads && mat !== undefined ? selectMainBrainInlineImageIds(opts.uploads, ids).skipReasons : undefined;

  const readInline = (loaded: ReturnType<MainBrainUploadReader["getUpload"]>, rec: AttDesc) => {
    if (budget <= 0) return undefined;
    if (loaded && opts.uploads && rec.size <= MAX_INLINE_TEXT_BYTES) {
      try { const bytes = opts.uploads.readUploadBytes(loaded); if (isTextSnippet(rec.mimeType, bytes)) return bytes.toString("utf8"); }
      catch { /* non-fatal */ }
      return undefined;
    }
    return !loaded ? fbSnip.files.get(rec.name) : undefined;
  };
  const emitBlock = (tag: string, attrs: string, raw: string, cap: number, dots = "...") => {
    const clipped = clipText(redact(raw), Math.max(0, cap), dots);
    budget = Math.max(0, budget - clipped.length);
    lines.push(`<${tag} ${attrs}>\n${clipped}\n</${tag}>`);
  };

  for (const id of ids) {
    const loaded = opts.uploads?.getUpload(id) ?? null;
    if (loaded?.record.internalOnly) continue;
    const fb = fbMap.get(id), rec: AttDesc | undefined = loaded?.record ?? fb;
    if (!rec) { lines.push(`- [附件] id=${id} (元数据暂不可用)`); continue; }

    const name = redact(rec.name).replace(/[\r\n]+/g, " ").trim() || "attachment";
    const dur = [rec.duration, rec.recordedDuration].find((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
    const dim = typeof rec.width === "number" && rec.width > 0 && typeof rec.height === "number" && rec.height > 0 ? `, ${rec.width}x${rec.height}` : "";
    const meta = `${rec.mimeType}, ${fmtBytes(rec.size)}${dur !== undefined ? `, ${Math.max(1, Math.round(dur))}s` : ""}${dim}`;
    const hint = `仅在有权限且需要执行时，可经 kulo_dispatch 传入 attachments:["${rec.id}"]`, line = (tag: string) => `- [${tag}] id=${rec.id} name=${name} (${meta})`;
    const emitFile = (tag: string, raw: string) => {
      lines.push(line(tag));
      emitBlock("file_content", `id="${escAttr(rec.id)}" name="${escAttr(name)}"`, raw, Math.min(MAX_INLINE_TEXT_CHARS, budget));
    };

    if (rec.kind === "audio") {
      const nativeAudio = matAudioIds.has(rec.id);
      const baseLabel = rec.presentation === "voice" ? "语音消息" : "音频";
      lines.push(line(nativeAudio ? `${baseLabel} · 已附带原生音频输入` : baseLabel));
      const tr = rec.transcript ?? fb?.transcript;
      const fbAudio = fbSnip.audios[audioIdx++] ?? "";
      const text = (tr?.status !== "failed" ? tr?.text?.trim() : "") || fbAudio;
      if (!nativeAudio && text) {
        if (budget > 0) emitBlock("audio_transcript", `id="${escAttr(rec.id)}"`, text, budget, "…");
        else lines.push(`  (语音转写预算已满，id=${rec.id})`);
      } else if (!nativeAudio) lines.push(`  (${tr?.status === "failed" ? `转写失败${tr.error ? `：${redact(tr.error)}` : ""}` : "无语音转写"}；${hint})`);
    } else if (rec.kind === "image") {
      const svg = rec.mimeType.toLowerCase().startsWith("image/svg+xml") ? readInline(loaded, rec) : undefined;
      if (svg !== undefined) emitFile("SVG 图片 · 源码已内联", svg);
      else lines.push(line(
        mat === undefined ? `图片 · 历史附件，${hint}`
          : mat.has(rec.id) ? "图片 · 已附带视觉输入"
          : `图片 · 未内联视觉输入（${imgSkips?.get(rec.id) ?? "同步失败"}），${hint}`,
      ));
    } else if (rec.kind === "video") {
      const frames = videoFrameLabels.get(rec.id);
      const hasAud = videoHasAudio.has(rec.id);
      if (matVideoIds.has(rec.id)) {
        lines.push(line(`视频 · 已附带原生视频输入，${hint}`));
      } else if (frames?.length || hasAud) {
        const parts: string[] = [];
        if (frames?.length) parts.push(`已回退为 ${frames.length} 帧关键画面（时间点：${frames.join("、")}）`);
        if (hasAud) parts.push("并附带视频原声音频轨");
        lines.push(line(`视频 · ${parts.join("")}，${hint}`));
      } else lines.push(line(`视频 · 未内联，${hint}`));
      const tr = rec.transcript ?? fb?.transcript;
      if (!matVideoIds.has(rec.id) && tr?.status !== "failed" && tr?.text?.trim() && budget > 0) emitBlock("video_transcript", `id="${escAttr(rec.id)}"`, tr.text.trim(), Math.min(MAX_INLINE_TEXT_CHARS, budget));
    } else {
      const inlineText = readInline(loaded, rec);
      if (inlineText !== undefined) emitFile("文本文件 · 内容已内联", inlineText);
      else lines.push(line(`文件 · 未内联，${hint}`));
    }
  }
  return lines.length ? `<kulo_attachments>\n${lines.join("\n")}\n</kulo_attachments>` : "";
}

async function* readChunks(h: fs.promises.FileHandle, size: number): AsyncGenerator<Uint8Array> {
  for (let off = 0; off < size; ) {
    const buf = Buffer.alloc(Math.min(EXECUTION_FILE_CHUNK_BYTES, size - off));
    const { bytesRead } = await h.read(buf, 0, buf.length, off);
    if (bytesRead <= 0) break;
    off += bytesRead;
    yield bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
  }
}

async function* singleChunk(buf: Buffer) {
  for (let off = 0; off < buf.byteLength; off += EXECUTION_FILE_CHUNK_BYTES) {
    yield buf.subarray(off, Math.min(buf.byteLength, off + EXECUTION_FILE_CHUNK_BYTES));
  }
}

export async function materializeImages(
  envMgr: EnvManager, uploads: Pick<KuloUploadStore, "getUpload">,
  envId: string, convId: number, attIds: readonly string[], epoch: number,
  assertActive: () => Promise<void> = async () => {}, caps?: MainBrainEffectiveCapabilityHints,
): Promise<ExternalAgentInputAttachment[]> {
  const allowImg = caps?.imageInput !== false;
  const allowAud = caps?.audioInput === true;
  const allowVid = caps?.videoInput === true;
  const { eligibleIds: imgIds } = allowImg && attIds.length ? selectMainBrainInlineImageIds(uploads, attIds) : { eligibleIds: [] };
  const { eligibleIds: audIds } = allowAud && attIds.length ? selectMainBrainInlineAudioIds(uploads, attIds) : { eligibleIds: [] };
  const videoIds: string[] = [];
  if ((allowImg || allowAud || allowVid) && attIds.length) {
    const seenV = new Set<string>();
    for (const id of attIds) {
      if (!id || seenV.has(id) || videoIds.length >= 2) continue;
      seenV.add(id);
      const l = uploads.getUpload(id);
      if (l && !l.record.internalOnly && l.record.kind === "video") videoIds.push(id);
    }
  }
  const hasAny = imgIds.length > 0 || audIds.length > 0 || videoIds.length > 0;
  const desc = hasAny ? envMgr.getEnvDescriptor(envId) : undefined;
  if (!hasAny || !desc?.online || !desc.rootDir) return [];
  const pApi = desc.platform === "win32" ? path.win32 : path.posix;
  const scratch = pApi.join(desc.rootDir.replace(/[\\/]+$/, "") || desc.rootDir, "scratch", `main-brain-conv-${convId}`);
  const inputsDir = pApi.join(scratch, "inputs"), env = envMgr.createExecutionEnv(envId, scratch);
  try { getOrThrow(await env.createDir(inputsDir, { recursive: true }, BACKGROUND_CONTEXT)); } catch { return []; }

  const out: ExternalAgentInputAttachment[] = [];
  const writeStreamed = async (id: string, targetName: string, kind: "image" | "audio" | "video", mimeOverride?: string): Promise<number> => {
    await assertActive();
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.kind !== kind || loaded.record.internalOnly) return 0;
    let h: fs.promises.FileHandle | undefined;
    try {
      h = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const { size } = await h.stat();
      let sha = loaded.record.sha256;
      if (!sha) {
        const hasher = createHash("sha256");
        for await (const c of readChunks(h, size)) hasher.update(c);
        sha = hasher.digest("hex");
      }
      const written = await writeExecutionFile({
        env, root: scratch, target: pApi.join(inputsDir, targetName), size, hash: sha,
        chunks: readChunks(h, size), overwrite: true, assertActive, context: BACKGROUND_CONTEXT,
      });
      out.push({ id: loaded.record.id, name: loaded.record.name, mimeType: mimeOverride ?? loaded.record.mimeType, path: written.path, size, sha256: sha });
      return size;
    } catch (err) { if (err instanceof MainBrainScopeError) throw err; return 0; }
    finally { await h?.close().catch(() => {}); }
  };
  const writeBuf = async (id: string, name: string, targetName: string, mimeType: string, bytes: Buffer) => {
    await assertActive();
    const sha = createHash("sha256").update(bytes).digest("hex");
    try {
      const written = await writeExecutionFile({
        env, root: scratch, target: pApi.join(inputsDir, targetName), size: bytes.byteLength, hash: sha,
        chunks: singleChunk(bytes), overwrite: true, assertActive, context: BACKGROUND_CONTEXT,
      });
      out.push({ id, name, mimeType, path: written.path, size: bytes.byteLength, sha256: sha });
    } catch (err) { if (err instanceof MainBrainScopeError) throw err; }
  };

  const ep = Math.max(1, epoch);
  for (const [idx, id] of imgIds.entries()) {
    const loaded = uploads.getUpload(id);
    if (loaded) await writeStreamed(id, `e${ep}-${String(idx + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`, "image");
  }
  let mediaBytesUsed = 0;
  for (const [idx, id] of audIds.entries()) {
    const loaded = uploads.getUpload(id);
    const mime = loaded ? normalizeExternalAudioMimeType(loaded.record.mimeType) : undefined;
    if (loaded && mime && (!caps?.audioMimeTypes || caps.audioMimeTypes.has(mime))) {
      if (allowVid && mediaBytesUsed + loaded.record.size > PI_NATIVE_MEDIA_MAX_TOTAL_BYTES) continue;
      mediaBytesUsed += await writeStreamed(id, `e${ep}-a${String(idx + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`, "audio", mime);
    }
  }
  let remImgSlots = Math.max(0, MAX_IMG - imgIds.length);
  for (const [vIdx, vid] of videoIds.entries()) {
    await assertActive();
    const loaded = uploads.getUpload(vid);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "video") continue;
    const rawVideoMime = allowVid ? normalizePiVideoMimeType(loaded.record.mimeType) : undefined;
    if (rawVideoMime && (!caps?.videoMimeTypes || caps.videoMimeTypes.has(rawVideoMime))
      && loaded.record.size <= PI_NATIVE_MEDIA_MAX_FILE_BYTES
      && mediaBytesUsed + loaded.record.size <= PI_NATIVE_MEDIA_MAX_TOTAL_BYTES) {
      const writtenSize = await writeStreamed(vid, `e${ep}-v${String(vIdx + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`, "video", rawVideoMime);
      if (writtenSize > 0) {
        mediaBytesUsed += writtenSize;
        continue;
      }
    }
    const cacheKey = loaded.record.sha256 || `${loaded.record.id}:${loaded.record.size}`;
    if (allowImg && remImgSlots > 0) {
      const extracted = await extractVideoFallbackFrames(loaded.filePath, {
        cacheKey, durationSec: loaded.record.duration, maxFrames: remImgSlots,
      }).catch(() => undefined);
      for (const [fIdx, frame] of (extracted?.frames ?? []).entries()) {
        await writeBuf(
          `${vid}:frame:${frame.label}`, `${loaded.record.name}#${frame.label}.jpg`,
          `e${ep}-v${vIdx + 1}-f${fIdx + 1}.jpg`, frame.mimeType, frame.bytes,
        );
        remImgSlots--;
      }
    }
    if (allowAud) {
      const track = await extractVideoAudioTrack(loaded.filePath, { cacheKey }).catch(() => undefined);
      if (track && (!caps?.audioMimeTypes || caps.audioMimeTypes.has(track.mimeType))
        && (!allowVid || mediaBytesUsed + track.bytes.byteLength <= PI_NATIVE_MEDIA_MAX_TOTAL_BYTES)) {
        await writeBuf(
          `${vid}:audio`, `${loaded.record.name}.mp3`,
          `e${ep}-v${vIdx + 1}-audio.mp3`, track.mimeType, track.bytes,
        );
        mediaBytesUsed += track.bytes.byteLength;
      }
    }
  }
  return out;
}
