import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { INTERNAL_TELEMETRY_DIAG_CODES, stripInternalTelemetryBlocks } from "./internal-telemetry-strip.js";
import type { ObservedToolCallOutcome } from "./run-health-policy.js";

export const MISSING_TOOL_RESULT_ERROR_CODE = "missing_result";

interface ToolDiagnostic {
  code?: string;
  message?: string;
  severity?: string;
}

function isToolDiagnostic(value: unknown): value is ToolDiagnostic {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { code, message, severity } = value as Record<string, unknown>;
  return (code === undefined || typeof code === "string") &&
    (message === undefined || typeof message === "string") &&
    (severity === undefined || typeof severity === "string");
}

function readDiagnostics(data: EntryRecord["data"]): ToolDiagnostic[] | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.diagnostics)) {
    return undefined;
  }
  const diagnostics: readonly unknown[] = data.diagnostics;
  return diagnostics.filter(isToolDiagnostic);
}

export function extractOutcomesForAssistantRound(
  assistantEntry: EntryRecord,
  resultEntries: readonly EntryRecord[],
): ObservedToolCallOutcome[] {
  const assistantMsg = assistantEntry.model?.[0];
  if (!assistantMsg || assistantMsg.role !== "assistant" || !Array.isArray(assistantMsg.content)) return [];
  const calls = assistantMsg.content.filter(
    (part): part is Extract<typeof part, { type: "toolCall" }> => part?.type === "toolCall",
  );
  if (calls.length === 0) return [];

  const resultByCallId = new Map<string, EntryRecord>();
  for (const entry of resultEntries) {
    const msg = entry.model?.[0];
    if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
      resultByCallId.set(msg.toolCallId, entry);
    }
  }

  return calls.map((call) => {
    const resEntry = resultByCallId.get(call.id);
    const resMsg = resEntry?.model?.[0];
    if (!resEntry || !resMsg || resMsg.role !== "toolResult") {
      return {
        name: call.name,
        arguments: call.arguments,
        isError: true,
        errorCode: MISSING_TOOL_RESULT_ERROR_CODE,
        errorText: "Tool result missing or aborted",
      };
    }

    const textParts: string[] = [];
    for (const part of Array.isArray(resMsg.content) ? resMsg.content : []) {
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      const cleaned = stripInternalTelemetryBlocks(part.text);
      if (cleaned !== part.text && cleaned.trim() === "") continue;
      textParts.push(cleaned);
    }
    const outputText = textParts[0];
    const extraOutputTexts = textParts.length > 1 ? textParts.slice(1) : undefined;

    const diagnostics = readDiagnostics(resEntry.data);
    const nonTelemetryDiagnostics = diagnostics?.filter((d) => !d.code || !INTERNAL_TELEMETRY_DIAG_CODES.has(d.code));
    const errorDiag = nonTelemetryDiagnostics?.find((d) => d.severity === "error") ?? nonTelemetryDiagnostics?.[0];
    const isError = Boolean(resMsg.isError);
    const errorCode = isError ? errorDiag?.code : undefined;
    const errorText = isError
      ? [errorDiag?.message, outputText].filter((s): s is string => Boolean(s && s.trim())).join(" ") || undefined
      : undefined;

    const rawMsgDuration = (resMsg as { durationMs?: unknown }).durationMs;
    const durationMs = typeof rawMsgDuration === "number" && Number.isFinite(rawMsgDuration) && rawMsgDuration >= 0
      ? rawMsgDuration
      : undefined;

    return {
      name: call.name,
      arguments: call.arguments,
      isError,
      ...(errorCode ? { errorCode } : {}),
      ...(errorText ? { errorText } : {}),
      ...(outputText !== undefined ? { outputText } : {}),
      ...(extraOutputTexts ? { extraOutputTexts } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  });
}

export function appendGuidanceToLastMessage(messages: readonly Message[], guidanceText: string): readonly Message[] {
  let targetIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === "user" || role === "toolResult") { targetIdx = i; break; }
  }
  if (targetIdx < 0) return messages;

  const target = messages[targetIdx]!;
  let updated: Message;
  if (target.role === "user") {
    updated = typeof target.content === "string"
      ? { ...target, content: target.content ? `${target.content}\n\n${guidanceText}` : guidanceText }
      : { ...target, content: [...target.content, { type: "text", text: `\n\n${guidanceText}` }] };
  } else if (target.role === "toolResult") {
    updated = { ...target, content: [...target.content, { type: "text", text: `\n\n${guidanceText}` }] };
  } else {
    return messages;
  }

  const next = [...messages];
  next[targetIdx] = updated;
  return next;
}
