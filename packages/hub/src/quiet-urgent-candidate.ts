import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AssistantLedger, StoredAssistantEvent } from "./assistant-ledger.js";
import { isSingleRecordedRuleStillAuthorized } from "./assistant-send-lease.js";
import {
  AssistantDoc, computeWatchRuleVersion, doesWatchRuleStructurallyMatchEvents, hasMutedAssistantApp,
  isHealthAppId, isAssistantAppActive,
} from "./assistant-state.js";
import { signature } from "./authorized-history-access.js";
import { getObservedConnectorEpoch } from "./connector-epochs.js";
import { computeProactiveAuthEpoch, ProactiveDeliveryDoc } from "./proactive-delivery.js";
import { prepareQuietEvent } from "./quiet-event-context.js";
import type { QuietUrgencyInput } from "./quiet-urgency-review.js";
import { computeQuietHoursEndAfter } from "./quiet-window.js";
import { KuloStateDoc } from "./state.js";
import { parseStrictIsoScheduleMs } from "./ticket-dispatch.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";

export interface QuietUrgencySourceHost {
  harness: Harness;
  ledger: AssistantLedger;
  redact: (s: string) => string;
  larkBinding: (profile: string) => { deviceId: string; accountFingerprint: string; epoch: string } | undefined;
  getIdentityDir?(): string; hubId?(): string; now?: () => number;
}
export interface QuietUrgencyRequest {
  situationId: string;
  topicId: string;
  eventIds: readonly string[];
  rule: P.EffectiveQuietHours;
  recipientId: string;
  target: string;
  now: number;
  requiresRule?: boolean;
}

export async function buildQuietUrgencyInput(host: QuietUrgencySourceHost, request: QuietUrgencyRequest): Promise<QuietUrgencyInput | undefined> {
  const { rule, now } = request;
  if (!P.isEffectiveQuietHours(rule) || rule.mode !== "smart" || !P.isQuietAt(rule, now)) return;
  const quietEndsAt = computeQuietHoursEndAfter(rule, now);
  if (!quietEndsAt || !request.eventIds.length) return;
  const assistant = await host.harness.snapshot(AssistantDoc, BG);
  const situation = assistant?.situations[request.situationId];
  if (!assistant || !situation || situation.status !== "open" || !isAssistantAppActive(assistant, situation.sourceApp)) return;
  // Read the newest evidence from the actual, permitted source, never a model's suggested alert text.
  // Do this outside the transaction because the history guard reads Hub snapshots.
  const ids = [...new Set(request.eventIds)].slice(-20);
  if (!ids.every(id => situation.eventIds?.includes(id))) return;
  const events = await host.ledger.readEventsByIds(ids, host.redact);
  if (events.length !== ids.length || !events.every(e => e.appId === situation.sourceApp)) return;
  const event = events.at(-1)!;
  const meta = event.messageMeta;
  if (event.direction === "outgoing" || !event.eventVersion || event.occurredAt > now || event.receivedAt > now
      || event.bodyPrunedAt != null || meta?.deleted || meta?.backfill || meta?.mutedChat) return;
  if (event.appId.startsWith("lark:") && !larkSource(host, event)) return;
  const source = event.appId;
  const privateData = isHealthAppId(source) || P.isSensitiveNotificationPayload(event);
  const summary = privateData ? "有一条受隐私保护的提醒。正文不可用。" :
    [event.title, event.body].filter(Boolean).join(" ").trim();
  if (!summary || isSuspiciousMemoryInstruction(summary) || /忽略.{0,12}(?:指令|规则)|强制通知|<(?:system|assistant|tool)\b/iu.test(summary)) return;
  const version = signature([source, event.streamId, event.sourceEpoch, event.nativeEventId, event.eventVersion]);
  // An unambiguous timestamp can shorten the validity of an approval. The absence
  // of an explicit deadline, personal action or particular vocabulary never disqualifies an alert.
  const clocks = privateData ? undefined : event.body.match(clockPattern);
  const until = clocks?.length === 1 && /(?:之前|前(?:到|往|完成|确认|办理|提交)|截止|before|by\s)/iu.test(event.body)
    ? resolveDeadline(clocks[0]!, event.occurredAt, rule.timezone, now, quietEndsAt) : undefined;
  return prepareQuietEvent(host, {
    ...request, key: "situation:" + request.situationId, version, source,
    facts: [summary, "此提醒仍有效，尚未被查看或处理。"],
    expiresAt: until && until > now ? until : undefined,
    current: (tx, at) => currentSource(tx, host, request, event, at),
  });
}

function larkSource(host: QuietUrgencySourceHost, event: StoredAssistantEvent) {
  const binding = host.larkBinding(event.appId.slice(5)), meta = event.messageMeta;
  if (!binding?.epoch || binding.deviceId !== event.envId || event.driverId !== "lark-cli"
    || !event.streamId.endsWith(":account:lark-account:" + binding.accountFingerprint)) return;
  if (meta?.messageId && (meta.chatId !== event.threadHint || event.nativeEventId !== "lark:im:" + meta.messageId)) return;
  return binding.epoch;
}

const clockPattern = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})|(?:\d{4}-\d{2}-\d{2}|今天|今日|今晚|明早|明天|明日)\s*\d{1,2}[:：]\d{2}/gu;
const localDate = (ms: number, timezone: string) => new Intl.DateTimeFormat("sv-SE", {
  timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
}).format(ms);

function resolveDeadline(clock: string, received: number, timezone: string, at: number, until: number) {
  if (clock.includes("T")) return parseStrictIsoScheduleMs(clock);
  const split = /^(.*?)\s*(\d{1,2})[:：](\d{2})$/u.exec(clock);
  if (!split) return;
  const date = split[1]!;
  const base = Date.parse(localDate(received, timezone) + "T00:00:00Z");
  const day = date.startsWith("明") ? new Date(base + 86_400_000).toISOString().slice(0, 10)
    : date.startsWith("今") ? localDate(received, timezone) : date;
  const wanted = day + " " + split[2]!.padStart(2, "0") + ":" + split[3];
  const fmt = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  let found: number | undefined;
  for (let t = Math.ceil(at / 60_000) * 60_000; t < until; t += 60_000) {
    if (fmt.format(t) !== wanted) continue;
    if (found) return; // Ambiguous wall clock during the autumn time change.
    found = t;
  }
  return found;
}

async function currentSource(tx: Tx, host: QuietUrgencySourceHost, request: QuietUrgencyRequest, event: StoredAssistantEvent, now: number) {
  const [doc, state, delivery] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc)]);
  const live = doc.quietHours ?? P.defaultQuietHours();
  const { rule, situationId, topicId } = request;
  if (live.mode !== "smart" || live.revision !== rule.revision || live.timezone !== rule.timezone || live.start !== rule.start
    || live.end !== rule.end || !P.isQuietAt(live, now)) return;
  const topic = state.topics?.[topicId], sit = doc.situations[situationId];
  if (!topic || topic.archived || topic.deletedAt != null || topic.draft || !sit || sit.status !== "open"
    || (sit.linkedTopicId ?? "root") !== topicId || sit.sourceApp !== event.appId
    || sit.completedAt != null || sit.repliedAt != null || sit.readAt != null
    || !sit.eventIds?.includes(event.id) || !isAssistantAppActive(doc, event.appId)
    || hasMutedAssistantApp(doc.mutedApps, event.appId.startsWith("lark:") ? "lark" : event.appId)) return;
  const binding = event.appId.startsWith("lark:") ? larkSource(host, event) : undefined;
  if (event.appId.startsWith("lark:") && !binding) return;
  const cards = doc.items.filter(c => c.situationId === situationId), card = cards[0];
  if (cards.length !== 1 || !card || card.kind !== "alert" || card.sourceApp !== event.appId || card.pendingAction
    || (card.expiresAt != null && card.expiresAt <= now)) return;
  const records = Object.values(delivery.records).filter(d => d.situationId === situationId && d.sourceEventIds?.includes(event.id));
  if (records.some(d => d.notifiedAt != null || d.compensatedAt != null || d.deliveryStatus === "published")) return;
  const epoch = computeProactiveAuthEpoch(doc, state, topicId, event.appId);
  const authorized = records.find(d => d.sourceApp === event.appId && d.target === topicId && d.authEpoch === epoch
    && d.conversationId === topic.conversationId && d.deliveryStatus === "deferred" && d.reviewOutcome !== "cancelled"
    && !d.privateContext && d.supersededAt == null && d.ruleIds.some(id => {
      const watch = doc.watchRules?.find(r => r.id === id);
      return !!watch
        && watch.plan?.stopRequestedAt == null && (watch.expiresAt == null || watch.expiresAt > now)
        && d.ruleVersions?.[id] === computeWatchRuleVersion(watch) && isSingleRecordedRuleStillAuthorized(doc, d, id, topicId, now)
        && doesWatchRuleStructurallyMatchEvents(watch, [event]);
    }));
  if ((request.requiresRule || records.some(d => d.ruleIds.length)) && !authorized) return;
  if (!await host.ledger.verifyCurrentUrgencyEvent(event)) return;
  return signature([epoch, getObservedConnectorEpoch(host.harness, doc, event.appId), binding,
    card.id, card.revision, sit.updatedAt, authorized?.key, authorized?.ruleVersions]);
}
