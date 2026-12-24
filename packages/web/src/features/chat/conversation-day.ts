import { translate } from "../../kulo-i18n";

export type HistoryDays = "all" | "today" | "yesterday" | "7" | "30";

const dateFormats = new Map<string, Intl.DateTimeFormat>();

// Always use calendar days in the user's time zone, including DST changes.
function startOfDay(date: Date, offset = 0): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

export function historyRange(days: HistoryDays, now = new Date()) {
  if (days === "all") return {};
  if (days === "yesterday") return { after: startOfDay(now, -1), before: startOfDay(now) };
  return { after: startOfDay(now, days === "today" ? 0 : 1 - Number(days)), before: startOfDay(now, 1) };
}

export function conversationDay(createdAt?: number, now = new Date()) {
  if (createdAt == null || !Number.isFinite(createdAt)) return;
  const date = new Date(createdAt);
  const day = startOfDay(date);
  if (!Number.isFinite(day)) return;
  if (day === startOfDay(now)) return translate("今天", "Today");
  if (day === startOfDay(now, -1)) return translate("昨天", "Yesterday");
  const locale = translate("zh-CN", "en-US");
  const year = date.getFullYear() === now.getFullYear() ? undefined : "numeric";
  const key = `${locale}:${year}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, { year, month: "short", day: "numeric" });
    dateFormats.set(key, format);
  }
  return format.format(date);
}
