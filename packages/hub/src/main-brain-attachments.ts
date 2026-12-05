import type { UserMessage } from "@earendil-works/pi-ai";
import { isVisionImageMime, type ChatAttachment } from "@kulo/protocol";
import {
  MAX_INLINE_TEXT_BYTES,
  MAX_INLINE_TEXT_CHARS,
  type KuloUploadStore,
  type StoredUploadRecord,
} from "./uploads.js";

export const MAIN_BRAIN_INLINE_IMAGE_MAX_COUNT = 4;
export const MAIN_BRAIN_INLINE_IMAGE_MAX_FILE_BYTES = 3 * 1024 * 1024;
export const MAIN_BRAIN_INLINE_IMAGE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_INLINE_ATTACHMENT_CHARS = 36_000;

const TEXT_SNIPPET_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "image/svg+xml",
]);

const ATTACHMENT_CONTEXT_PREFIX = "<!--kulo-attachment-context-->";

export type MainBrainUploadReader = Pick<KuloUploadStore, "getUpload" | "readUploadBytes">;

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isProbablyTextBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return false;
  }
  return true;
}

function shouldInlineTextSnippet(mimeType: string, buf: Buffer): boolean {
  if (buf.byteLength === 0 || buf.byteLength > MAX_INLINE_TEXT_BYTES) return false;
  const baseMime = mimeType.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (!baseMime.startsWith("text/") && !TEXT_SNIPPET_MIMES.has(baseMime)) return false;
  return isProbablyTextBuffer(buf);
}

function escapeXmlAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function formatDuration(duration?: number, recordedDuration?: number): string {
  const value = typeof duration === "number" && Number.isFinite(duration) && duration > 0
    ? duration
    : typeof recordedDuration === "number" && Number.isFinite(recordedDuration) && recordedDuration > 0
      ? recordedDuration
      : undefined;
  return value !== undefined ? `, ${Math.max(1, Math.round(value))}s` : "";
}

function formatDimensions(width?: number, height?: number): string {
  return typeof width === "number" && width > 0 && typeof height === "number" && height > 0
    ? `, ${width}x${height}`
    : "";
}

type AttachmentDescriptor = Pick<
  StoredUploadRecord,
  "id" | "name" | "kind" | "mimeType" | "size" | "width" | "height" | "duration" | "recordedDuration" | "presentation" | "transcript" | "internalOnly"
>;

/**
 * Selects the ordered subset of uploaded images eligible for ACP inline image blocks
 * (matching `buildAcpPromptBlocks` limits: PNG/JPEG/WebP/GIF, <= 3 MiB each, <= 4 MiB total, <= 4 images).
 */
export function selectMainBrainInlineImageIds(
  uploads: Pick<KuloUploadStore, "getUpload">,
  attachmentIds: readonly string[],
): {
  eligibleIds: string[];
  skipReasons: Map<string, string>;
} {
  const eligibleIds: string[] = [];
  const skipReasons = new Map<string, string>();
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const id of attachmentIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "image") continue;
    const { mimeType, size } = loaded.record;
    if (!isVisionImageMime(mimeType)) {
      skipReasons.set(id, `格式 ${mimeType} 不支持内联视觉`);
      continue;
    }
    if (eligibleIds.length >= MAIN_BRAIN_INLINE_IMAGE_MAX_COUNT) {
      skipReasons.set(id, `超过单轮最多 ${MAIN_BRAIN_INLINE_IMAGE_MAX_COUNT} 张内联图片上限`);
      continue;
    }
    if (size > MAIN_BRAIN_INLINE_IMAGE_MAX_FILE_BYTES) {
      skipReasons.set(id, "单张图片超过 3 MiB 内联上限");
      continue;
    }
    if (totalBytes + size > MAIN_BRAIN_INLINE_IMAGE_MAX_TOTAL_BYTES) {
      skipReasons.set(id, "总图片体积超过 4 MiB 内联上限");
      continue;
    }
    totalBytes += size;
    eligibleIds.push(id);
  }
  return { eligibleIds, skipReasons };
}

/**
 * Extracts `<file_content ...>` / `<audio_transcript>` snippets already persisted in
 * `entry.model[0].content` as a fallback when `uploads` store is unavailable during delta replay.
 */
function extractInlineSnippetsFromModelContent(
  content: UserMessage["content"] | undefined,
): { fileContentsByName: Map<string, string>; audioTranscripts: string[] } {
  const fileContentsByName = new Map<string, string>();
  const audioTranscripts: string[] = [];
  if (!Array.isArray(content)) return { fileContentsByName, audioTranscripts };
  for (const block of content) {
    if (!block || block.type !== "text" || typeof block.text !== "string") continue;
    if (!block.text.startsWith(ATTACHMENT_CONTEXT_PREFIX)) continue;
    const fileRe = /<file_content name="([^"]+)">\n([\s\S]*?)\n<\/file_content>/g;
    for (const match of block.text.matchAll(fileRe)) {
      const name = match[1]?.replaceAll('\\"', '"');
      const body = match[2];
      if (name && body !== undefined && !fileContentsByName.has(name)) {
        fileContentsByName.set(name, body);
      }
    }
    const audioRe = /<audio_transcript>\n([\s\S]*?)\n<\/audio_transcript>/g;
    for (const match of block.text.matchAll(audioRe)) {
      const body = match[1]?.trim();
      if (body) audioTranscripts.push(body);
    }
  }
  return { fileContentsByName, audioTranscripts };
}

export interface BuildMainBrainAttachmentContextOptions {
  uploads?: MainBrainUploadReader;
  attachmentIds?: readonly string[];
  fallbackAttachments?: readonly ChatAttachment[];
  modelContent?: UserMessage["content"];
  /**
   * When defined (live/steer turn), indicates the exact set of image attachment IDs
   * materialized into inline ACP vision blocks for this turn. When undefined (delta replay),
   * images are described as metadata-only unless re-sent.
   */
  materializedImageIds?: ReadonlySet<string>;
  redact?: (text: string) => string;
}

/**
 * Builds a structured `<kulo_attachments>` text block for the ACP Main Brain carrying:
 * - attachment IDs, display names, MIME types, sizes, durations/dimensions (no raw Hub paths),
 * - audio/voice ASR transcripts (`<audio_transcript>`),
 * - inline UTF-8 text snippets (`<file_content>`) for small text/code/JSON/SVG files,
 * - explicit inline vision status for images and dispatch guidance for large/binary files.
 */
export function buildMainBrainAttachmentPromptContext(options: BuildMainBrainAttachmentContextOptions): string {
  const redact = options.redact ?? ((text: string) => text);
  const fallbackById = new Map<string, ChatAttachment>();
  for (const att of options.fallbackAttachments ?? []) {
    if (att?.id && !fallbackById.has(att.id)) fallbackById.set(att.id, att);
  }

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of options.attachmentIds ?? []) {
    if (typeof id === "string" && id.trim() && !seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }
  for (const att of options.fallbackAttachments ?? []) {
    if (att?.id && !seen.has(att.id)) {
      seen.add(att.id);
      orderedIds.push(att.id);
    }
  }
  if (orderedIds.length === 0) return "";

  const modelFallback = extractInlineSnippetsFromModelContent(options.modelContent);
  let fallbackAudioIdx = 0;
  let remainingInlineChars = MAX_TOTAL_INLINE_ATTACHMENT_CHARS;
  const imageSkipReasons = options.uploads && options.materializedImageIds !== undefined
    ? selectMainBrainInlineImageIds(options.uploads, orderedIds).skipReasons
    : undefined;

  const lines: string[] = [];

  for (const id of orderedIds) {
    const loaded = options.uploads?.getUpload(id) ?? null;
    if (loaded?.record.internalOnly) continue;
    const fallback = fallbackById.get(id);
    const record: AttachmentDescriptor | undefined = loaded?.record ?? fallback;
    if (!record) {
      lines.push(`- [附件] id=${id} (资源元数据暂不可用)`);
      continue;
    }

    const safeName = redact(record.name).replace(/[\r\n]+/g, " ").trim() || "attachment";
    const metaParts = `${record.mimeType}, ${formatByteSize(record.size)}${formatDuration(record.duration, record.recordedDuration)}${formatDimensions(record.width, record.height)}`;

    if (record.kind === "audio") {
      const label = record.presentation === "voice" ? "语音消息" : "音频";
      lines.push(`- [${label}] id=${record.id} name=${safeName} (${metaParts})`);
      const transcript = record.transcript ?? fallback?.transcript;
      const directTranscriptText = transcript?.status !== "failed" ? transcript?.text?.trim() : "";
      const fallbackTranscriptText = !directTranscriptText ? modelFallback.audioTranscripts[fallbackAudioIdx++] : undefined;
      const transcriptText = directTranscriptText || fallbackTranscriptText || "";
      if (transcriptText) {
        if (remainingInlineChars > 0) {
          const cleanTranscript = redact(transcriptText);
          const clipped = cleanTranscript.length > remainingInlineChars
            ? `${cleanTranscript.slice(0, remainingInlineChars)}\n… [truncated]`
            : cleanTranscript;
          remainingInlineChars = Math.max(0, remainingInlineChars - clipped.length);
          lines.push(`<audio_transcript id="${escapeXmlAttr(record.id)}">\n${clipped}\n</audio_transcript>`);
        } else {
          lines.push(`  (语音转写因单条消息内联文本预算已满未展开，附件 id=${record.id})`);
        }
      } else if (transcript?.status === "failed") {
        const err = transcript.error ? `：${redact(transcript.error)}` : "";
        lines.push(`  (语音转写失败${err}；如需处理原始音频可经 kulo_dispatch 传入 attachments:["${record.id}"])`);
      } else {
        lines.push(`  (未获取到语音转写；如需处理原始音频可经 kulo_dispatch 传入 attachments:["${record.id}"])`);
      }
      continue;
    }

    if (record.kind === "image") {
      let inlineSvgSnippet: string | undefined;
      if (record.mimeType.toLowerCase().startsWith("image/svg+xml")) {
        if (loaded && options.uploads && record.size <= MAX_INLINE_TEXT_BYTES && remainingInlineChars > 0) {
          try {
            const bytes = options.uploads.readUploadBytes(loaded);
            if (shouldInlineTextSnippet(record.mimeType, bytes)) {
              inlineSvgSnippet = bytes.toString("utf8");
            }
          } catch { /* non-fatal */ }
        } else if (!loaded && remainingInlineChars > 0) {
          inlineSvgSnippet = modelFallback.fileContentsByName.get(record.name);
        }
      }

      if (inlineSvgSnippet !== undefined) {
        lines.push(`- [SVG 图片 · 源码已内联] id=${record.id} name=${safeName} (${metaParts})`);
        const clipped = clipInlineText(redact(inlineSvgSnippet), remainingInlineChars);
        remainingInlineChars = Math.max(0, remainingInlineChars - clipped.length);
        lines.push(`<file_content id="${escapeXmlAttr(record.id)}" name="${escapeXmlAttr(safeName)}">\n${clipped}\n</file_content>`);
      } else if (options.materializedImageIds === undefined) {
        lines.push(`- [图片 · 历史附件，未重新附带图像本体；如需查看可经 kulo_dispatch 传入 attachments:["${record.id}"]] id=${record.id} name=${safeName} (${metaParts})`);
      } else if (options.materializedImageIds.has(record.id)) {
        lines.push(`- [图片 · 已附带视觉输入] id=${record.id} name=${safeName} (${metaParts})`);
      } else {
        const reason = imageSkipReasons?.get(record.id) ?? "未能同步视觉输入到执行节点";
        lines.push(`- [图片 · 未内联视觉输入（${reason}），可经 kulo_dispatch 传入 attachments:["${record.id}"] 交给执行智能体查看] id=${record.id} name=${safeName} (${metaParts})`);
      }
      continue;
    }

    if (record.kind === "video") {
      lines.push(`- [视频 · 未内联媒体本体，可经 kulo_dispatch 传入 attachments:["${record.id}"] 处理] id=${record.id} name=${safeName} (${metaParts})`);
      const transcript = record.transcript ?? fallback?.transcript;
      if (transcript?.status !== "failed" && transcript?.text?.trim() && remainingInlineChars > 0) {
        const clipped = clipInlineText(redact(transcript.text.trim()), remainingInlineChars);
        remainingInlineChars = Math.max(0, remainingInlineChars - clipped.length);
        lines.push(`<video_transcript id="${escapeXmlAttr(record.id)}">\n${clipped}\n</video_transcript>`);
      }
      continue;
    }

    // kind === "file"
    let inlineText: string | undefined;
    if (loaded && options.uploads && record.size <= MAX_INLINE_TEXT_BYTES && remainingInlineChars > 0) {
      try {
        const bytes = options.uploads.readUploadBytes(loaded);
        if (shouldInlineTextSnippet(record.mimeType, bytes)) {
          inlineText = bytes.toString("utf8");
        }
      } catch { /* non-fatal; fall back to metadata */ }
    } else if (!loaded && remainingInlineChars > 0) {
      inlineText = modelFallback.fileContentsByName.get(record.name);
    }

    if (inlineText !== undefined) {
      lines.push(`- [文本文件 · 内容已内联] id=${record.id} name=${safeName} (${metaParts})`);
      const clipped = clipInlineText(redact(inlineText), remainingInlineChars);
      remainingInlineChars = Math.max(0, remainingInlineChars - clipped.length);
      lines.push(`<file_content id="${escapeXmlAttr(record.id)}" name="${escapeXmlAttr(safeName)}">\n${clipped}\n</file_content>`);
    } else {
      lines.push(`- [文件 · 未内联内容，可经 kulo_dispatch 传入 attachments:["${record.id}"] 交给执行智能体读取] id=${record.id} name=${safeName} (${metaParts})`);
    }
  }

  if (lines.length === 0) return "";
  return `<kulo_attachments>\n${lines.join("\n")}\n</kulo_attachments>`;
}

function clipInlineText(text: string, remainingBudget: number): string {
  const limit = Math.min(MAX_INLINE_TEXT_CHARS, Math.max(0, remainingBudget));
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... [truncated]`;
}
