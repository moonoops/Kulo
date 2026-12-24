import { isPreviewRun } from "./orchestrator-preview.js";
import { ToolTask, defineExtension, hook, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { redactSensitiveText } from "@kulo/protocol";
import * as RO from "./report-overflow.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { KuloStateDoc, isOrchestratorConversation } from "./state.js";
import type { KuloUploadStore } from "./uploads.js";

export {
  ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST, ORCHESTRATOR_TOOL_OVERFLOW_HEAD_CHARS,
  ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES, ORCHESTRATOR_TOOL_OVERFLOW_MAX_LINES,
  ORCHESTRATOR_TOOL_OVERFLOW_TAIL_CHARS, ORCHESTRATOR_TOOL_OVERFLOW_THRESHOLD_CHARS,
  TOOL_OVERFLOW_MARKER_PREFIX, TOOL_OVERFLOW_MARKER_RE, containsToolOverflowMarker,
} from "./report-overflow.js";

export interface OrchestratorToolOverflowEvent {
  kind: "spilled" | "degraded_redaction" | "degraded_io"; conversationId: number; toolName: string; callId: string; assetId?: string;
}
export interface OrchestratorToolOverflowOptions {
  uploads: KuloUploadStore; redact: (text: string) => string; isKnownSecret?: (text: string) => boolean;
  thresholdChars?: number; headChars?: number; tailChars?: number; onEvent?: (event: OrchestratorToolOverflowEvent) => void;
}

const replaceText = (out: ToolExecutionResult["output"], text: string): NonNullable<ToolExecutionResult["output"]> =>
  [{ type: "text", text }, ...(out ?? []).filter((p) => p.type !== "text")];
const BLOCKED = new Set(["blocked", "tool_unavailable", "invalid_arguments"]);

export function createOrchestratorToolOverflowExtension(o: OrchestratorToolOverflowOptions) {
  const thr = o.thresholdChars ?? RO.ORCHESTRATOR_TOOL_OVERFLOW_THRESHOLD_CHARS;
  const headN = o.headChars ?? RO.ORCHESTRATOR_TOOL_OVERFLOW_HEAD_CHARS;
  const tailN = o.tailChars ?? RO.ORCHESTRATOR_TOOL_OVERFLOW_TAIL_CHARS;
  const redact = (t: string) => o.redact(redactSensitiveText(t));

  return defineExtension({
    name: "kulo-orchestrator-tool-overflow",
    hooks: [hook(ToolTask, {
      afterTool: async (call, res, api, ctx) => {
        if (call.parent !== undefined || !RO.ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST.has(call.name) || !res.output?.length) return;
        if (res.diagnostics?.some((d) => d.code !== undefined && BLOCKED.has(d.code))) return;
        const parts = res.output.filter(
          (p): p is Extract<NonNullable<ToolExecutionResult["output"]>[number], { type: "text" }> => p.type === "text" && typeof p.text === "string",
        );
        if (!parts.length) return;
        const raw = parts.map((p) => p.text).join("\n");
        if (!RO.shouldSpillText(raw, thr)) return;
        const [st, sets] = await Promise.all([api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx)]);
        const cid = Number(api.conversationId);
        if (!isOrchestratorConversation(api.conversationId, st) || isActiveSettingsConversation(api.conversationId, sets) || !Number.isSafeInteger(cid) || cid < 1) return;

        const failRedact = () => {
          o.onEvent?.({ kind: "degraded_redaction", conversationId: cid, toolName: call.name, callId: call.id });
          const note = `[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="redaction_verification_failed"] Output omitted after redaction check.`;
          return { ...res, output: replaceText(res.output, note) };
        };
        let clean: string;
        try {
          const c = redact(raw);
          if (redact(c) !== c || o.isKnownSecret?.(c)) return failRedact();
          clean = c;
        } catch { return failRedact(); }
        if (!RO.shouldSpillText(clean, thr)) return clean === raw ? undefined : { ...res, output: replaceText(res.output, clean) };

        const { head, tail } = RO.sliceHeadTail(clean, headN, tailN);
        if (await isPreviewRun(api, ctx, st)) {
          const note = `[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="preview_only"] Partial output only. Read smaller ranges for the rest.`;
          return { ...res, output: replaceText(res.output, [head, note, tail].filter(Boolean).join("\n\n")) };
        }
        const tok = call.id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 32) || "call";
        try {
          const saved = RO.persistOverflowSpill({
            uploads: o.uploads, name: `tool-overflow-${call.name}-${tok}.txt`, mimeType: "text/plain", text: clean,
            ownerId: `agent:${cid}`, idempotencyKey: `tool-overflow:${cid}:${call.id}`, bindScopes: [`conversation:${cid}`], internalKind: "tool-overflow",
          });
          const { head: ph, tail: pt } = RO.sliceHeadTail(redact(saved.persistedText), headN, tailN);
          const marker = `${RO.TOOL_OVERFLOW_MARKER_PREFIX}asset_id="${saved.id}" tool="${call.name}" total_chars=${saved.persistedText.length} preview_head=${ph.length}] Full output saved; use kulo_inspect_asset(asset_id="${saved.id}", offset=${ph.length}) if you need more.`;
          const diag = call.name === "bash" && res.diagnostics ? res.diagnostics.filter((d) => d.code !== "full_output") : res.diagnostics;
          o.onEvent?.({ kind: "spilled", conversationId: cid, toolName: call.name, callId: call.id, assetId: saved.id });
          return { ...res, ...(diag !== undefined ? { diagnostics: diag } : {}), output: replaceText(res.output, pt ? `${ph}\n\n${marker}\n\n${pt}` : `${ph}\n\n${marker}`) };
        } catch {
          o.onEvent?.({ kind: "degraded_io", conversationId: cid, toolName: call.name, callId: call.id });
          const deg = `[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="storage_unavailable"]`;
          return { ...res, output: replaceText(res.output, tail ? `${head}\n\n${deg}\n\n${tail}` : `${head}\n\n${deg}`) };
        }
      },
    })],
  });
}
