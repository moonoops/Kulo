import { safeJsonForXmlTag, type AssistantWatchRule } from "@kulo/protocol";
import type { StoredAssistantEvent } from "./assistant-ledger.js";
import { evaluateWatchRulesForEvents, formatWatchRulesForPrompt } from "./assistant-proactive.js";
import { isCriticalSafetyAlert } from "./assistant-proactive-guard.js";
import {
  buildSorterSystemPrompt, deriveMatterSituationKey, normalizeSorterDisposition,
  parseSorterOutput, type SorterParsedResult,
} from "./assistant-state.js";
import { safeSliceEnd } from "./rawrag-chunker.js";
import { compact } from "./core/validation.js";

export const MAX_SORTER_PROMPT_EVENTS = 12;
export const SORTER_MAX_TOKENS = 600;
export function sorterEventText(events: readonly StoredAssistantEvent[]) {
  const fmt = (ev: StoredAssistantEvent) => compact({
    app: ev.appLabel, appId: ev.appId, sender: (ev.sender ?? ev.title).slice(0, safeSliceEnd(ev.sender ?? ev.title, 256)),
    senderTruncated: (ev.sender ?? ev.title).length > 256 || undefined, subtitle: ev.subtitle, direction: ev.direction,
    mentionsMe: ev.messageMeta?.mentionsMe || undefined, mentionsAll: ev.messageMeta?.mentionsAll || undefined,
    mutedChat: ev.messageMeta?.mutedChat || undefined, messagePosition: ev.messageMeta?.messagePosition,
    body: ev.body.slice(0, safeSliceEnd(ev.body, 600)), bodyTruncated: ev.body.length > 600 || undefined,
    at: new Date(ev.occurredAt).toISOString(),
  });
  const payload = events.length > MAX_SORTER_PROMPT_EVENTS
    ? [...events.slice(0, 2).map(fmt), { omittedEvents: events.length - MAX_SORTER_PROMPT_EVENTS, note: "middle burst omitted" }, ...events.slice(-10).map(fmt)]
    : events.map(fmt);
  return `<untrusted_events>\n${safeJsonForXmlTag(payload)}\n</untrusted_events>`;
}

function effectiveSample(events: readonly StoredAssistantEvent[]): StoredAssistantEvent {
  const s = events.at(-1)!;
  const mentionsMe = events.length > 1 && events.some((e) => e.messageMeta?.mentionsMe === true);
  if (events.length === 1 || (!s.messageMeta && !mentionsMe)) return s;
  return {
    ...s,
    messageMeta: {
      ...(s.messageMeta ?? {}), ...(mentionsMe ? { mentionsMe: true } : {}),
      backfill: events.every((e) => e.messageMeta?.backfill === true) || undefined,
      deleted: events.every((e) => e.messageMeta?.deleted === true) || undefined,
    },
  };
}

// Production and isolated replays share exactly the same candidate selection,
// prompt, response grammar and mandatory rules. No dispatch occurs here.
export function prepareSorter(
  events: readonly StoredAssistantEvent[], rules: readonly AssistantWatchRule[], now: number, instructions?: string,
) {
  if (!events.length) throw new Error("sorter_empty_batch");
  const { deterministicMatches, semanticCandidates } = evaluateWatchRulesForEvents(rules, events, now);
  const sample = effectiveSample(events);
  const safetyAlert = events.find((e) => isCriticalSafetyAlert({ sourceApp: e.appId, title: e.title, summary: e.body }));
  const allowedIds = new Set(semanticCandidates.map((r) => r.id));
  const rp = formatWatchRulesForPrompt(semanticCandidates);
  const sourceDigest = (e: StoredAssistantEvent) =>
    `[${e.appLabel}] ${e.title || e.sender || ""}${e.body ? `：${e.body}` : ""}`.trim().slice(0, 200);
  const normalize = (parsed: SorterParsedResult) => {
    const ids = [...new Set([...deterministicMatches.map((r) => r.id), ...(parsed.matchedRuleIds ?? [])])];
    const ruleEvidence = ids.length ? Object.fromEntries(ids.map((id) => {
      const rule = deterministicMatches.find((r) => r.id === id);
      if (!rule) return [id, parsed.ruleEvidence?.[id] ?? parsed.evidence ?? "模型标记命中，未附单条依据"];
      const criteria = [rule.apps?.length && "应用", rule.chatIds?.length && "会话", rule.senders?.length && "发件人", rule.keywords?.length && "关键词"];
      return [id, `${criteria.filter(Boolean).join("、")}符合订阅条件`];
    })) : undefined;
    const result: SorterParsedResult = safetyAlert ? {
      ...parsed, category: "security", disposition: "notify_brain", urgency: "high", suggested: "remind",
      digest: sourceDigest(safetyAlert), title: safetyAlert.title.slice(0, 80), evidence: "家庭安全告警",
    } : parsed;
    return normalizeSorterDisposition(compact({ ...result, matchedRuleIds: ids.length ? ids : undefined, ruleEvidence }), sample, { hasMatchedRule: !!ids.length });
  };
  return {
    deterministicMatches, semanticCandidates, systemPrompt: buildSorterSystemPrompt(instructions),
    requiredAlert: Boolean(safetyAlert),
    userContent: `${rp ? `${rp}\n` : ""}${sorterEventText(events)}`,
    parse: (raw: string) => normalize(parseSorterOutput(raw, sample, allowedIds)),
    mandatory: () => normalize({
      digest: sourceDigest(sample),
      category: sample.appId === "home-assistant" ? "security" : "general", disposition: "notify_brain", urgency: "high",
      situationKey: deriveMatterSituationKey(sample, events),
      title: (sample.title || sample.appLabel).slice(0, 80),
    }),
  };
}
