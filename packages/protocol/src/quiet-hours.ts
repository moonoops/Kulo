import type { AssistantQuietHours } from "./assistant.js";

export type EffectiveQuietHours = Required<Pick<AssistantQuietHours, "enabled" | "start" | "end" | "mode" | "revision" | "timezone">>;
export const defaultQuietHours = (timezone = Intl.DateTimeFormat().resolvedOptions().timeZone): EffectiveQuietHours => ({
  enabled: true, start: "23:00", end: "08:00", mode: "smart", timezone, revision: 0,
});

export function validQuietTime(value: unknown): value is string {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}
export function validQuietZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 128 || /^[+-]/.test(value)) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; }
  catch { return false; }
}
export function isEffectiveQuietHours(input: unknown): input is EffectiveQuietHours {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const q = input as Partial<EffectiveQuietHours>;
  return typeof q.enabled === "boolean" && validQuietTime(q.start) && validQuietTime(q.end) && q.start !== q.end &&
    (q.mode === "smart" || q.mode === "strict") && validQuietZone(q.timezone) && Number.isSafeInteger(q.revision) && q.revision! >= 0;
}

let clock: { zone: string; formatter: Intl.DateTimeFormat } | undefined;

/** Invalid rules cannot authorize an alert. The interval is [start, end) in the Hub-selected zone. */
export function isQuietAt(rule: AssistantQuietHours, now = Date.now()): boolean {
  if (!rule || typeof rule.enabled !== "boolean" || !Number.isFinite(now)) return true;
  if (!rule.enabled) return false;
  if (!validQuietTime(rule.start) || !validQuietTime(rule.end) || rule.start === rule.end) return true;
  try {
    const zone = rule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (clock?.zone !== zone) {
      clock = { zone, formatter: new Intl.DateTimeFormat("en-GB", {
        hourCycle: "h23", timeZone: zone, hour: "2-digit", minute: "2-digit",
      }) };
    }
    const local = clock.formatter.format(now);
    return rule.start < rule.end ? local >= rule.start && local < rule.end : local >= rule.start || local < rule.end;
  } catch { return true; }
}
