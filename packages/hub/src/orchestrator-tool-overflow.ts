import {
  ToolTask,
  defineExtension,
  hook,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { redactSensitiveText } from "@kulo/protocol";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { KuloStateDoc, isOrchestratorConversation } from "./state.js";
import type { KuloUploadStore } from "./uploads.js";

export const ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST = new Set<string>(["read", "bash", "web_fetch"]);
export const ORCHESTRATOR_TOOL_OVERFLOW_THRESHOLD_CHARS = 24_000;
export const ORCHESTRATOR_TOOL_OVERFLOW_HEAD_CHARS = 8_000;
export const ORCHESTRATOR_TOOL_OVERFLOW_TAIL_CHARS = 6_000;
export const ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES = 44 * 1024;
export const ORCHESTRATOR_TOOL_OVERFLOW_MAX_LINES = 1_600;
export const TOOL_OVERFLOW_MARKER_PREFIX = "[KULO_TOOL_OVERFLOW ";
export const TOOL_OVERFLOW_MARKER_RE = /\[KULO_TOOL_OVERFLOW\s+asset_id="([^"]+)"/i;

export interface OrchestratorToolOverflowEvent {
  kind: "spilled" | "degraded_redaction" | "degraded_io";
  conversationId: number;
  toolName: string;
  callId: string;
  assetId?: string;
}

export interface OrchestratorToolOverflowOptions {
  uploads: KuloUploadStore;
  redact: (text: string) => string;
  isKnownSecret?: (text: string) => boolean;
  thresholdChars?: number;
  headChars?: number;
  tailChars?: number;
  onEvent?: (event: OrchestratorToolOverflowEvent) => void;
}

export function containsToolOverflowMarker(text: string): boolean {
  return text.includes(TOOL_OVERFLOW_MARKER_PREFIX) || TOOL_OVERFLOW_MARKER_RE.test(text);
}

function countLines(text: string): number {
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function safeEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end;
  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? end - 1 : end;
}

function safeStart(text: string, start: number): number {
  if (start <= 0 || start >= text.length) return start;
  const prev = text.charCodeAt(start - 1);
  const next = text.charCodeAt(start);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? start + 1 : start;
}

function sliceHeadTail(text: string, headChars: number, tailChars: number): { head: string; tail: string } {
  const head = text.slice(0, safeEnd(text, Math.min(headChars, text.length)));
  if (head.length >= text.length || tailChars <= 0) return { head, tail: "" };
  const tailStart = safeStart(text, Math.max(head.length, text.length - tailChars));
  return { head, tail: text.slice(tailStart) };
}

function replaceTextOutput(output: ToolExecutionResult["output"], replacement: string): NonNullable<ToolExecutionResult["output"]> {
  const nonText = (output ?? []).filter((part) => part.type !== "text");
  return [{ type: "text", text: replacement }, ...nonText];
}

function shouldSpill(text: string, thresholdChars: number): boolean {
  return (
    text.length > thresholdChars ||
    Buffer.byteLength(text, "utf8") > ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES ||
    countLines(text) > ORCHESTRATOR_TOOL_OVERFLOW_MAX_LINES
  );
}

/**
 * Simple pi-style head+tail overflow handler for oversized tool outputs:
 * redacts, saves the full output to an internal artifact, and returns a bounded head+tail preview
 * safely under pi-durable's 50 KiB truncation ceiling without mutating offered tools or KV Cache.
 */
export function createOrchestratorToolOverflowExtension(options: OrchestratorToolOverflowOptions) {
  const thresholdChars = options.thresholdChars ?? ORCHESTRATOR_TOOL_OVERFLOW_THRESHOLD_CHARS;
  const headChars = options.headChars ?? ORCHESTRATOR_TOOL_OVERFLOW_HEAD_CHARS;
  const tailChars = options.tailChars ?? ORCHESTRATOR_TOOL_OVERFLOW_TAIL_CHARS;

  return defineExtension({
    name: "kulo-orchestrator-tool-overflow",
    hooks: [
      hook(ToolTask, {
        afterTool: async (call, result, api, context) => {
          if (call.parent !== undefined || !ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST.has(call.name)) return undefined;
          if (!Array.isArray(result.output) || result.output.length === 0) return undefined;
          if (result.diagnostics?.some((d) => d.code === "blocked" || d.code === "tool_unavailable" || d.code === "invalid_arguments")) return undefined;

          const textParts = result.output.filter(
            (part): part is Extract<NonNullable<ToolExecutionResult["output"]>[number], { type: "text" }> =>
              part.type === "text" && typeof part.text === "string",
          );
          if (textParts.length === 0) return undefined;

          const combinedRaw = textParts.map((part) => part.text).join("\n");
          if (!shouldSpill(combinedRaw, thresholdChars)) return undefined;

          const [state, settingsDoc] = await Promise.all([
            api.snapshot(KuloStateDoc, context),
            api.snapshot(SettingsAssistantDoc, context),
          ]);
          if (
            !isOrchestratorConversation(api.conversationId, state) ||
            isActiveSettingsConversation(api.conversationId, settingsDoc)
          ) {
            return undefined;
          }

          const convNum = Number(api.conversationId);
          if (!Number.isSafeInteger(convNum) || convNum < 1) return undefined;

          let redactedText: string;
          try {
            const firstPass = options.redact(redactSensitiveText(combinedRaw));
            const secondPass = options.redact(redactSensitiveText(firstPass));
            if (secondPass !== firstPass || options.isKnownSecret?.(firstPass)) {
              options.onEvent?.({ kind: "degraded_redaction", conversationId: convNum, toolName: call.name, callId: call.id });
              return {
                ...result,
                output: replaceTextOutput(result.output, `[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="redaction_verification_failed"] Output omitted after redaction check.`),
              };
            }
            redactedText = firstPass;
          } catch {
            options.onEvent?.({ kind: "degraded_redaction", conversationId: convNum, toolName: call.name, callId: call.id });
            return {
              ...result,
              output: replaceTextOutput(result.output, `[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="redaction_verification_failed"] Output omitted after redaction check.`),
            };
          }

          if (!shouldSpill(redactedText, thresholdChars)) {
            return redactedText === combinedRaw ? undefined : { ...result, output: replaceTextOutput(result.output, redactedText) };
          }

          const { head, tail } = sliceHeadTail(redactedText, headChars, tailChars);
          const safeToken = call.id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 32) || "call";
          try {
            const ownerId = `agent:${convNum}`;
            const saved = options.uploads.saveUpload({
              name: `tool-overflow-${call.name}-${safeToken}.txt`,
              mimeType: "text/plain",
              bytes: Buffer.from(redactedText, "utf8"),
              ownerId,
              idempotencyKey: `tool-overflow:${convNum}:${call.id}`,
              internalOnly: true,
              internalKind: "tool-overflow",
            });
            options.uploads.bindAttachments([saved], `conversation:${convNum}`, ownerId);
            const loaded = options.uploads.getUpload(saved.id);
            const persistedText = loaded ? options.uploads.readUploadBytes(loaded).toString("utf8") : redactedText;
            const { head: persistedHead, tail: persistedTail } = sliceHeadTail(
              options.redact(redactSensitiveText(persistedText)),
              headChars,
              tailChars,
            );
            const marker = `${TOOL_OVERFLOW_MARKER_PREFIX}asset_id="${saved.id}" tool="${call.name}" total_chars=${persistedText.length} preview_head=${persistedHead.length}] Full output saved; use kulo_inspect_asset(asset_id="${saved.id}", offset=${persistedHead.length}) if you need more.`;
            const preview = persistedTail ? `${persistedHead}\n\n${marker}\n\n${persistedTail}` : `${persistedHead}\n\n${marker}`;
            const nextDiagnostics =
              call.name === "bash" && result.diagnostics
                ? result.diagnostics.filter((diag) => diag.code !== "full_output")
                : result.diagnostics;
            options.onEvent?.({ kind: "spilled", conversationId: convNum, toolName: call.name, callId: call.id, assetId: saved.id });
            return {
              ...result,
              ...(nextDiagnostics !== undefined ? { diagnostics: nextDiagnostics } : {}),
              output: replaceTextOutput(result.output, preview),
            };
          } catch {
            options.onEvent?.({ kind: "degraded_io", conversationId: convNum, toolName: call.name, callId: call.id });
            const degraded = `[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="storage_unavailable"]`;
            return {
              ...result,
              output: replaceTextOutput(result.output, tail ? `${head}\n\n${degraded}\n\n${tail}` : `${head}\n\n${degraded}`),
            };
          }
        },
      }),
    ],
  });
}
