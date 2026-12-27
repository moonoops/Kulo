import {
  KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, isUneditedIdentityPlaceholder,
} from "./prompts/identity-templates.js";

export const SOUL_FILE = "SOUL.md" as const;
export const PROACTIVE_PREFERENCES_FILE = "proactive-preferences.md" as const;
export const PROACTIVE_PREFERENCES_PENDING_FILE = ".proactive-preferences.pending.json" as const;
export const MANAGED_IDENTITY_DIRECTORY_KEY = "managed:identity";

export function buildPendingRecoveryReceiptKey(p: {
  operation: "save" | "rollback";
  directoryRevision: number;
  expectedPreferencesRevision: number;
  expectedSha256: string | null;
  targetSha256: string | null;
  opDigest: string;
}): string {
  return `pending-rec:${p.operation}:${p.directoryRevision}:${p.expectedPreferencesRevision}:${p.expectedSha256 ?? "null"}:${p.targetSha256 ?? "null"}:${p.opDigest}`;
}

export interface ProactivePreferenceCandidate {
  track?: "requested" | "unrequested"; isCritical?: boolean;
  kind?: "morning_brief" | "reminder" | "opportunity" | "decision_revision" | "watch_hit" | string;
  topicId?: string; topicTitle?: string; sourceApp?: string; sender?: string;
  keywords?: readonly string[]; title?: string; summary?: string; nowMs?: number; timezone?: string;
  /** Transient single-card UI ignore/dismiss flags — NEVER treated as a durable unsubscribe (§3.3). */
  dismissedOnce?: boolean; dismissCount?: number;
}
export interface ProactivePreferenceEvaluation {
  allowed: boolean;
  action: "allow" | "defer_quiet_hours" | "suppress_muted_topic" | "suppress_morning_brief" | "suppress_proactive";
  reason?: string; matchedDirective?: string; quietWindow?: { start: string; end: string };
  morningBriefDisabled: boolean; mutedTopics: string[];
}

/** Single-card `dismiss` / `snooze` / `resolve` actions NEVER auto-write `proactive-preferences.md` (§3.3). */
export const shouldPersistProactivePreferenceForCardAction = (action: "dismiss" | "snooze" | "resolve" | "explicit_unsubscribe") =>
  action === "explicit_unsubscribe";

export { hasExplicitProactivePreferenceIntent } from "./interaction-feedback.js";

const STOP_TOPIC_WORDS = new Set(["这种", "这类", "这些", "那个", "这个", "以后", "之后", "再也", "所有", "全部", "主动", "提醒", "this", "that", "these", "those", "all", "any", "future", "proactive", "reminders", "reminder"]);
const PROACTIVE_BOILERPLATE_LINES = new Set<string>(
  [KULO_IDENTITY_TEMPLATES[PROACTIVE_PREFERENCES_FILE], KULO_IDENTITY_TEMPLATES_ZH[PROACTIVE_PREFERENCES_FILE]]
    .flatMap((tpl) => tpl.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean)),
);

function cleanMutedTerm(raw: string): string | undefined {
  const c = raw.replace(/^[「『"“'`(\[（【\s]+|[」』"”'`)\]）】\s]+$/g, "")
    .replace(/^(?:关于|有关|针对|for|about|topic)\s*/i, "")
    .replace(/\s*(?:的(?:消息|事情|事项|话题|通知|提醒|邮件)|(?:话题|类消息|相关|事项))$/i, "").trim();
  return [...c].length < 2 || STOP_TOPIC_WORDS.has(c.toLowerCase()) ? undefined : c;
}

function parseQuietWindowFromLine(line: string): { startMin: number; endMin: number; start: string; end: string } | undefined {
  if (!/(?:静默|免打扰|勿扰|别打扰|不要打扰|不要提醒|安静时段|休息|quiet|do\s*not\s*disturb|\bdnd\b|mute\s+hours)/i.test(line)) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = /(?:^|[^\d])([01]?\d|2[0-3]):([0-5]\d)\s*(?:[-~–—至到]|to)\s*(?:(?:次日|第二天|next\s*day)\s*)?([01]?\d|2[0-3]):([0-5]\d)(?:$|[^\d])/i.exec(line);
  if (hhmm) {
    const [sh, sm, eh, em] = [+hhmm[1]!, +hhmm[2]!, +hhmm[3]!, +hhmm[4]!];
    return sh * 60 + sm === eh * 60 + em ? undefined : { startMin: sh * 60 + sm, endMin: eh * 60 + em, start: `${pad(sh)}:${pad(sm)}`, end: `${pad(eh)}:${pad(em)}` };
  }
  const zh = /(晚上|夜间|夜里|下午|凌晨|早上|上午)?\s*(\d{1,2})(?:\s*(?:点|时)(半|[0-5]?\d分?)?)?\s*(?:[-~–—至到]|to)\s*(?:次日|第二天)?\s*(晚上|夜间|夜里|下午|凌晨|早上|上午)?\s*(\d{1,2})\s*(?:点|时)(半|[0-5]?\d分?)?/.exec(line);
  if (!zh) return undefined;
  const toHour = (p: string | undefined, h: number) => h > 23 ? null : p && /(?:晚上|夜间|夜里|下午)/.test(p) && h < 12 ? h + 12 : p && /凌晨/.test(p) && h === 12 ? 0 : h;
  const toMin = (m?: string) => (!m ? 0 : m === "半" ? 30 : Number.parseInt(m, 10) || 0);
  const sh = toHour(zh[1], +zh[2]!), eh = toHour(zh[4], +zh[5]!), sm = toMin(zh[3]), em = toMin(zh[6]);
  return sh === null || eh === null || sh * 60 + sm === eh * 60 + em ? undefined : { startMin: sh * 60 + sm, endMin: eh * 60 + em, start: `${pad(sh)}:${pad(sm)}`, end: `${pad(eh)}:${pad(em)}` };
}

export interface ParsedPreferenceQuietWindow { startMin: number; endMin: number; start: string; end: string; line: string }

export function cleanPreferenceDirectiveLines(prefsText: string): string[] {
  return prefsText.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim())
    .filter((l) => Boolean(l && !PROACTIVE_BOILERPLATE_LINES.has(l) && !l.startsWith("#") && !l.startsWith("<!--") && !/^[-*]\s*~~.+~~$/.test(l) && !/^~~.+~~$/.test(l)))
    .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim()).filter(Boolean);
}

export function extractProactivePreferenceQuietWindows(prefsText: string | undefined | null): ParsedPreferenceQuietWindow[] {
  if (!prefsText || isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, prefsText)) return [];
  return cleanPreferenceDirectiveLines(prefsText).flatMap((line) => { const qw = parseQuietWindowFromLine(line); return qw ? [{ ...qw, line }] : []; });
}

function isTimestampInWindow(nowMs: number, startMin: number, endMin: number, timezone?: string): boolean {
  const base: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  let fmt: Intl.DateTimeFormat;
  try { fmt = new Intl.DateTimeFormat("en-GB", { ...base, timeZone: timezone?.trim() || undefined }); } catch { fmt = new Intl.DateTimeFormat("en-GB", base); }
  const parts = fmt.formatToParts(nowMs), cur = +parts.find((p) => p.type === "hour")!.value * 60 + +parts.find((p) => p.type === "minute")!.value;
  return startMin < endMin ? cur >= startMin && cur < endMin : cur >= startMin || cur < endMin;
}

/** Pure plain-language evaluator for `proactive-preferences.md` (§3.3). */
export function evaluateProactivePreferencesText(prefsText: string | undefined | null, candidate: ProactivePreferenceCandidate): ProactivePreferenceEvaluation {
  if (!prefsText || isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, prefsText)) return { allowed: true, action: "allow", morningBriefDisabled: false, mutedTopics: [] };
  let morningBriefDisabled = false, morningLine: string | undefined, globalMuted = false, globalLine: string | undefined;
  const quietWindows: ParsedPreferenceQuietWindow[] = [], mutedEntries: Array<{ term: string; line: string }> = [];
  const addMuted = (raw: string, line: string) => {
    for (const part of raw.split(/[、,，;；/]/)) {
      const c = cleanMutedTerm(part);
      if (c && !mutedEntries.some((e) => e.term.toLowerCase() === c.toLowerCase())) mutedEntries.push({ term: c, line });
    }
  };
  for (const line of cleanPreferenceDirectiveLines(prefsText)) {
    const qw = parseQuietWindowFromLine(line);
    if (qw) quietWindows.push({ ...qw, line });
    if (/(?:关闭|取消|不要|停止|别发|暂停).{0,8}(?:晨报|早报)|(?:晨报|早报).{0,8}(?:关闭|取消|不要|停止|别发|暂停)|(?:disable|turn\s+off|no|skip|stop)\s+(?:the\s+)?morning\s+brief(?:ing)?s?/i.test(line)) {
      morningBriefDisabled = true; morningLine ??= line; continue;
    }
    if (!/(?:关于|有关|针对|[「『"“'])/.test(line)
      && /(?:暂停|关闭|停止|不要|禁止|别)(?:再)?(?:所有|全部|一切)?(?:自发|主动)(?:提醒|打扰|消息|通知)|(?:disable|pause|stop|no)\s+(?:all\s+)?(?:unrequested|proactive)\s+(?:reminders?|notifications?|check-?ins?)/i.test(line)) {
      globalMuted = true; globalLine ??= line; continue;
    }
    const listHdr = /^(?:免打扰(?:话题|主题|关键词|来源)?|退订(?:话题|主题)?|不再(?:自发|主动)?提醒|muted?\s+topics?|unsubscribed?(?:\s+topics?)?)\s*[:：]\s*(.+)$/i.exec(line);
    if (listHdr) { addMuted(listHdr[1]!, line); continue; }
    if (/(?:别再(?:主动)?(?:问|追问|提起)|不要再(?:主动)?(?:问|追问|提起)|不再(?:主动)?(?:问|追问|提起)|stop asking|never ask|别(?:再)?(?:自发|主动)?提醒|不要(?:再)?(?:自发|主动)?提醒|不再(?:自发|主动)?提醒|免打扰|退订|别推|勿扰|mute|unsubscribe|don't\s+remind|do\s+not\s+remind|stop\s+reminding|no\s+reminders?)/i.test(line)) {
      let matchedQuoted = false;
      for (const qm of line.matchAll(/[「『"“']([^」』"”'\n]{2,48})[」』"”']/g)) {
        addMuted(qm[1]!, line);
        matchedQuoted = true;
      }
      if (matchedQuoted) continue;
      const zhAbout = /(?:关于|有关|针对)\s*([^，,。；;\n]{2,36}?)\s*(?:的(?:消息|事情|事项|话题|通知|提醒|邮件))?\s*(?:以后|之后)?(?:就)?(?:别(?:再)?(?:自发|主动)?提醒|不要(?:再)?(?:自发|主动)?提醒|不再(?:自发|主动)?提醒|免打扰|退订|别推|勿扰)/.exec(line);
      if (zhAbout) { addMuted(zhAbout[1]!, line); continue; }
      const zhVerbFirst = /(?:别(?:再)?(?:自发|主动)?提醒|不要(?:再)?(?:自发|主动)?提醒|不再(?:自发|主动)?提醒|退订|免打扰)\s*(?:我)?(?:关于|有关)?\s*([^，,。；;\n]{2,36})/.exec(line);
      if (zhVerbFirst) { addMuted(zhVerbFirst[1]!, line); continue; }
      const zhSuffix = /^([^，,。；;:\n]{2,28}?)\s*(?:以后|之后)?(?:就)?(?:别(?:再)?(?:自发|主动)?提醒(?:我)?(?:了)?|不要(?:再)?(?:自发|主动)?提醒(?:我)?(?:了)?|不再(?:自发|主动)?提醒|免打扰|退订)/.exec(line);
      if (zhSuffix && !qw) { addMuted(zhSuffix[1]!, line); continue; }
      const enMatch = /(?:mute|unsubscribe(?:\s+from)?|stop\s+reminding(?:\s+me)?\s+about|do\s+not\s+remind(?:\s+me)?\s+about|don't\s+remind(?:\s+me)?\s+about|no\s+reminders?\s+(?:for|about))\s+(?:topic\s+)?([^.,;\n]{2,48})/i.exec(line);
      if (enMatch) addMuted(enMatch[1]!, line);
    }
  }

  const mutedTopics = mutedEntries.map((e) => e.term);
  if (candidate.isCritical) return { allowed: true, action: "allow", morningBriefDisabled, mutedTopics };
  if (typeof candidate.nowMs === "number" && Number.isFinite(candidate.nowMs)) {
    for (const w of quietWindows) if (isTimestampInWindow(candidate.nowMs, w.startMin, w.endMin, candidate.timezone)) {
      return { allowed: false, action: "defer_quiet_hours", reason: "proactive_preferences_quiet_hours", matchedDirective: w.line, quietWindow: { start: w.start, end: w.end }, morningBriefDisabled, mutedTopics };
    }
  }
  if (candidate.track !== "requested") {
    if (morningBriefDisabled && candidate.kind === "morning_brief") return { allowed: false, action: "suppress_morning_brief", reason: "morning_brief_disabled", matchedDirective: morningLine, morningBriefDisabled, mutedTopics };
    if (globalMuted) return { allowed: false, action: "suppress_proactive", reason: "proactive_globally_muted", matchedDirective: globalLine, morningBriefDisabled, mutedTopics };
    const haystacks = [candidate.topicId, candidate.topicTitle, candidate.sourceApp, candidate.sender, candidate.title, candidate.summary, ...(candidate.keywords ?? [])]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.toLowerCase());
    for (const entry of mutedEntries) if (haystacks.some((h) => h.includes(entry.term.toLowerCase()))) {
      return { allowed: false, action: "suppress_muted_topic", reason: `muted_topic:${entry.term}`, matchedDirective: entry.line, morningBriefDisabled, mutedTopics };
    }
  }
  return { allowed: true, action: "allow", morningBriefDisabled, mutedTopics };
}
