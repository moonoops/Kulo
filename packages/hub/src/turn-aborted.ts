import { defineEntry, type EntryDraft, type JsonObject } from "@earendil-works/pi-durable";
import type { ChatMessageSource } from "./chat-submissions.js";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface TurnAbortedEntryData {
  abortedAt: number;
  abortedTaskId?: number;
  reason: "user_abort";
  source?: ChatMessageSource;
}

export const TurnAbortedEntry = defineEntry<TurnAbortedEntryData & JsonObject>("kulo.turn-aborted");

function formatLocalTimestamp(ms: number): { abortedAt: string; weekday: string } {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMin);
  const tz = `${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;
  const abortedAt = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${tz}`;
  return { abortedAt, weekday: WEEKDAYS[d.getDay()]! };
}

export function formatTurnAbortedDisplayText(
  data: Pick<TurnAbortedEntryData, "source">,
  redact: (text: string) => string = (text) => text,
): string {
  const sourceName = data.source?.name ? redact(data.source.name).trim() : "";
  return sourceName ? `已停止回复 · ${sourceName}` : "已停止回复";
}

export function formatTurnAbortedModelContent(
  data: Pick<TurnAbortedEntryData, "abortedAt" | "source">,
  redact: (text: string) => string = (text) => text,
): string {
  const source = data.source
    ? {
        ...data.source,
        name: redact(data.source.name),
      }
    : undefined;
  const meta = {
    ...formatLocalTimestamp(data.abortedAt),
    ...(source ? { source } : {}),
  };
  return [
    "[KULO_TURN_ABORTED]",
    JSON.stringify(meta),
    "The response to the preceding user message was stopped by the user before completing. If this conversation is explicitly retried/continued with no new user message after this notice, answer that preceding user message; if a new user message follows, treat the preceding message as previously stopped by the user rather than unprocessed.",
  ].join("\n");
}

export function buildTurnAbortedEntryDraft(params: {
  abortedAt: number;
  abortedTaskId?: number;
  source?: ChatMessageSource;
  redact?: (text: string) => string;
}): EntryDraft {
  const redact = params.redact ?? ((text: string) => text);
  const source = params.source
    ? {
        ...params.source,
        name: redact(params.source.name),
      }
    : undefined;
  const data: TurnAbortedEntryData = {
    abortedAt: params.abortedAt,
    reason: "user_abort",
    ...(params.abortedTaskId !== undefined ? { abortedTaskId: params.abortedTaskId } : {}),
    ...(source ? { source } : {}),
  };
  return {
    kind: TurnAbortedEntry.kind,
    data: data as TurnAbortedEntryData & JsonObject,
    model: [
      {
        role: "user",
        content: formatTurnAbortedModelContent(data, redact),
        timestamp: params.abortedAt,
      },
    ],
  };
}
