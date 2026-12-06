import { defineEntry, type EntryDraft, type JsonObject } from "@earendil-works/pi-durable";
import type { ChatMessageSource } from "./chat-submissions.js";
import { compact } from "./core/validation.js";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const id = (t: string) => t;
const pad = (n: number) => String(n).padStart(2, "0");
const ABORT_NOTICE =
  "The response to the preceding user message was stopped by the user before completing. " +
  "If this conversation is explicitly retried/continued with no new user message after this notice, " +
  "answer that preceding user message; if a new user message follows, " +
  "treat the preceding message as previously stopped by the user rather than unprocessed.";
const redactSrc = (s: ChatMessageSource | undefined, r: (t: string) => string) => (s ? { ...s, name: r(s.name) } : undefined);

export interface TurnAbortedEntryData { abortedAt: number; abortedTaskId?: number; reason: "user_abort"; source?: ChatMessageSource }
export const TurnAbortedEntry = defineEntry<TurnAbortedEntryData & JsonObject>("kulo.turn-aborted");

export function formatLocalIsoTimestamp(ms: number) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  const tz = `${off >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${tz}`;
  return { iso, weekday: DAYS[d.getDay()]! };
}
export function formatTurnAbortedDisplayText(data: Pick<TurnAbortedEntryData, "source">, redact = id) {
  const name = data.source?.name ? redact(data.source.name).trim() : "";
  return name ? `已停止回复 · ${name}` : "已停止回复";
}
export function formatTurnAbortedModelContent(data: Pick<TurnAbortedEntryData, "abortedAt" | "source">, redact = id) {
  const { iso: abortedAt, weekday } = formatLocalIsoTimestamp(data.abortedAt);
  return ["[KULO_TURN_ABORTED]", JSON.stringify(compact({ abortedAt, weekday, source: redactSrc(data.source, redact) })), ABORT_NOTICE].join("\n");
}
export function buildTurnAbortedEntryDraft(
  p: { abortedAt: number; abortedTaskId?: number; source?: ChatMessageSource; redact?: (t: string) => string },
): EntryDraft {
  const r = p.redact ?? id;
  const data: TurnAbortedEntryData = compact({ abortedAt: p.abortedAt, reason: "user_abort" as const, abortedTaskId: p.abortedTaskId, source: redactSrc(p.source, r) });
  return {
    kind: TurnAbortedEntry.kind, data: data as TurnAbortedEntryData & JsonObject,
    model: [{ role: "user", content: formatTurnAbortedModelContent(data, r), timestamp: p.abortedAt }],
  };
}
