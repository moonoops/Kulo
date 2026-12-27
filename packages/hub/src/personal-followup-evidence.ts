import type { ConversationId, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { AssistantDoc, isAssistantAppActive } from "./assistant-state.js";
import { authorizedTurn, historyAccess, historyView, signature } from "./authorized-history-access.js";
import { BackstageBudgetDoc } from "./backstage-review.js";
import { isRealUserEntry, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { PROACTIVE_PREFERENCES_FILE, readIdentityContext } from "./identity-files.js";
import { evaluateProactivePreferencesText } from "./identity-proactive-prefs.js";
import { FOLLOWUP_SOURCE, FOLLOWUP_TTL, type FollowupReference } from "./personal-followup-state.js";
import { ProactiveDeliveryDoc } from "./proactive-delivery.js";
import { evaluateEffectiveQuietWindow } from "./quiet-window.js";
import { KuloSettingsDoc } from "./settings.js";
import { safeBackground } from "./specialist-models.js";
import { SubconsciousTendingDoc } from "./subconscious-tending.js";
import { resolveProactivePreferencesTextInTx } from "./work-handoff.js";

export interface FollowupEvidenceHost {
  memoryActive?: () => boolean;
  getRootConversationId: () => number;
  getIdentityDir: () => string;
  getUserName?: () => string | undefined;
  redactAsst: (text: string) => string;
}

const withdrawn = /(?:别|不(?:用|要|许|必|想)|禁止)(?:再|来|主动|跟我|你)?(?:问|追|提|联系|发|打扰|提醒|聊)|取消|改[到期天]|延期|推迟|不[去了做]|算了|忘[掉记]|(?:已经|已|都).{0,12}(?:过了|完[了成]|结束|解决|搞定|试[过了])|(?:试过|试完|给.{0,10}试了|搞定|结束|解决)了?|\b(?:forget|cancel(?:led)?|rescheduled?|postponed?|already|never mind|stop asking|don['’]t (?:ask|mention|follow))\b/iu;
const excluded = /(?:^|\n)\s*[>＞]|(?:转发|引用|原文|聊天记录|他人消息|forwarded message)\s*[:：\n]|(?:明天|记得|记住|请|麻烦|帮我)?.{0,6}(?:提醒我|帮我|叫我|通知我)|\bremind me\b|[“”「」『』]|(?:血压|血糖|病历|心率|药物|诊断|看病|健康数据)|\b(?:diagnosis|health data|blood pressure)\b/iu;
const unsafeDraft = /你(?:怎么|为什么|咋).{0,10}(?:没|还不|都不)|一直(?:在)?等你|记得(?:回|告诉|答复)我|想我了吗|你在吗|在吗[？?]?|(?:你|昨天|今天).{0,12}(?:已经|肯定|一定|都试过|试完了)|我(?:会|已经|帮你|刚刚).{0,10}(?:提醒|安排|发给|预约|订好|查[了到])|(?:焦虑|抑郁|压力大|失眠)|\b(?:you already|you must have|waiting for you|why haven['’]t you|reply to me)\b/iu;
export const safeFollowupDraft = (text: string) =>
  !!text && text.length <= 320 && !unsafeDraft.test(text) && !excluded.test(text)
  && !P.isSensitiveNotificationPayload({ appId: FOLLOWUP_SOURCE, title: "Kulo", body: text });

export async function followupScope(tx: Tx, host: FollowupEvidenceHost, shadow = false) {
  if (!host.memoryActive?.()) return;
  const doc = await tx.doc(SubconsciousTendingDoc);
  if (doc.mode !== (shadow ? "shadow" : "active")) return;
  const asst = await tx.doc(AssistantDoc);
  const bg = asst.backgroundModel;
  if (bg.mode === "off" || bg.mode === "auto" || bg.consent === "declined" || !isAssistantAppActive(asst, FOLLOWUP_SOURCE)) return;
  const access = await historyAccess(tx, { active: () => !!host.memoryActive?.(), shared: () => false, redact: host.redactAsst });
  const cid = host.getRootConversationId();
  const source = access.allowed.get(cid);
  if (!access.active || access.consent?.disabled || !source || source.topic.id !== "root" || source.scope !== null || source.topic.archived) return;
  const view = historyView(access, cid, "conversation", "preview");
  const budget = await tx.doc(BackstageBudgetDoc);
  const settings = await tx.doc(KuloSettingsDoc);
  const route = safeBackground(settings, bg);
  if (route.mode === "off" || (route.mode === "kulo-provider" && route.consent !== "granted")) return;
  const scope = signature([view.key, source.topic.assistantRevision, host.getUserName?.(), host.getIdentityDir(),
    settings.model, bg, budget.localOnly, budget.directApiGrant, budget.subscriptionGrant]);
  return { access, source, cid, scope, asst };
}
export type FollowupScope = NonNullable<Awaited<ReturnType<typeof followupScope>>>;

export async function followupPolicy(tx: Tx, host: FollowupEvidenceHost, scope: FollowupScope, now: number) {
  const identity = readIdentityContext(host.getIdentityDir());
  const prefs = await resolveProactivePreferencesTextInTx(tx, {
    explicitText: identity.find(d => d.file === PROACTIVE_PREFERENCES_FILE)?.text, projectId: null,
  });
  const quietHours = scope.asst.quietHours ?? P.defaultQuietHours();
  const timezone = quietHours.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const valid = P.isEffectiveQuietHours(quietHours);
  const smartQuiet = valid && quietHours.mode === "smart" && P.isQuietAt(quietHours, now);
  // A smart window changes Kulo's decision context. An explicit refusal or a
  // stricter personal preference stays binding, even when smart mode is on.
  const quiet = evaluateEffectiveQuietWindow({ nowMs: now,
    quietHours: valid && quietHours.mode === "strict" ? quietHours : undefined,
    proactivePreferencesText: prefs.text, timezone,
  });
  const allowed = (summary: string) => evaluateProactivePreferencesText(prefs.text, {
    track: "unrequested", topicId: "root", kind: "personal_followup", sourceApp: FOLLOWUP_SOURCE, title: "Kulo", summary, nowMs: now, timezone,
  }).allowed;
  return {
    quiet, smartQuiet, timezone, prefs: prefs.text, version: signature([identity, prefs, quietHours, timezone, smartQuiet]),
    allowed: (summary: string) => valid && allowed(summary),
  };
}

const contactFeedback = /主动(?:一?点|一些|几次|一点儿|性|太多)|(?:主动|经常|老是|总是|频繁|偶尔|随时|别再|别总|不要|减少|多|少|别).{0,10}(?:联系我|给我发|发消息|找我|打扰|提醒我|问我|来聊|关心我)|(?:找我|发消息|联系我|主动提醒).{0,10}(?:多点|少点|太多|太频繁|烦|喜欢|挺好)|\b(?:more|less) proactive\b|\b(?:message|contact|check in|reach out|follow up|ping)\b.{0,20}\b(?:often|less|more|frequently|rarely)\b/iu;

/** Context for tone and timing only. Never turn silence, feedback or previous
 * assistant messages into evidence for a fresh topic. No raw history is persisted. */
export async function readContactContext(tx: Tx, scope: FollowupScope, recentInputIds: readonly number[] = []) {
  const records = Object.values((await tx.doc(ProactiveDeliveryDoc)).records)
    .filter(r => r.conversationId === scope.cid && r.target === "root" && r.track === "unrequested"
      && r.deliveryStatus === "published" && !!r.publicationRef && !r.privateContext && r.reviewOutcome !== "cancelled")
    .map(r => ({ at: r.wakeSettledAt ?? r.createdAt, personal: r.sourceApp === FOLLOWUP_SOURCE }))
    .sort((a, b) => b.at - a.at).slice(0, 6);
  const page = await tx.scanEntries({ conversationId: scope.cid as ConversationId, order: "descending" }, 128);
  const entries = [...page.items].reverse();
  const userTimes: number[] = [], feedback: { at: number; text: string }[] = [];
  for (const t of transcriptPrivacyTurns(entries)) {
    const first = entries[t.from]!;
    if (t.private || !recentInputIds.includes(+first.id) || !KuloUserEntry.is(first) || first.data.attachments?.length || first.data.replyTo
      || first.data.agentDispatchIntent || first.data.forwarded || first.data.forwardedFrom
      || !isNonToolCallAssistantEntry(entries[t.to - 1]!)) continue;
    const word = authorizedTurn(scope.access, scope.source, entries.slice(t.from, t.to))
      .find(item => item.role === "user" && item.id === +first.id);
    if (!word) continue;
    userTimes.push(word.createdAt);
    if (word.text.length <= 160 && !excluded.test(word.text) && contactFeedback.test(word.text)
      && !P.isSensitiveNotificationPayload({ appId: FOLLOWUP_SOURCE, title: "Kulo", body: word.text })) {
      feedback.push({ at: word.createdAt, text: word.text });
    }
  }
  const recentContacts = records.map((r, i) => ({
    ...r,
    userSpokeAfter: userTimes.some(ts => ts > r.at && (!i || ts <= records[i - 1]!.at)),
  }));
  return { recentContacts, explicitFeedback: feedback.slice(-3) };
}

function directUserText(entry: EntryRecord): string | undefined {
  if (!KuloUserEntry.is(entry)) return;
  const d = entry.data;
  if (d.agentDispatchIntent || d.replyTo || d.attachments?.length || d.forwarded || d.forwardedFrom
    || d.privateContext || d.privateHealth || d.excludeFromMemory || d.relayRequestIds
    || typeof d.text !== "string" || (typeof d.requestId === "string" && d.requestId.startsWith("kulo:"))) return;
  const text = d.text.trim();
  if (!text || text.length > 800 || withdrawn.test(text) || excluded.test(text)
    || P.isSensitiveNotificationPayload({ appId: FOLLOWUP_SOURCE, title: "Kulo", body: text })) return;
  return text;
}

/** Read a short, complete and still-authorized slice starting at the original user line.
 * Any hidden or truncated subsequent turn is a reason to abstain, never evidence of silence. */
export async function readFollowupWords(tx: Tx, scope: FollowupScope, id: number, now: number, stopAt?: number) {
  const page = await tx.scanEntries({
    conversationId: scope.cid as ConversationId, minEntryId: id as EntryId, order: "ascending",
    ...(stopAt ? { maxEntryId: (stopAt - 1) as EntryId } : {}),
  }, 64);
  if (Number(page.items[0]?.id) !== id || page.next) return;
  const words: FollowupReference[] = [];
  for (const t of transcriptPrivacyTurns(page.items)) {
    const turn = page.items.slice(t.from, t.to), first = turn[0]!;
    if (!isRealUserEntry(first)) continue;
    const text = directUserText(first);
    if (!text || t.private || !isNonToolCallAssistantEntry(turn.at(-1)!)) return;
    const word = authorizedTurn(scope.access, scope.source, turn).find(w => w.role === "user" && w.id === +first.id);
    if (!word || word.text.trim() !== text || !Number.isFinite(word.createdAt) || word.createdAt > now
      || now - word.createdAt >= FOLLOWUP_TTL || words.length >= 6) return;
    words.push({ id: word.id, createdAt: word.createdAt, text });
  }
  return words[0]?.id === id ? words : undefined;
}

// Require concrete lexical overlap with this new direct turn before allowing a one-shot private hint.
export function relevantUserTurn(entries: readonly EntryRecord[], source: string) {
  const entry = entries.at(-1);
  const text = entry && directUserText(entry);
  if (!text) return false;
  const previous = source.toLowerCase();
  const terms = text.toLowerCase().match(/[a-z0-9]{4,}|[\p{Script=Han}]{2,}/gu) ?? [];
  return terms.some(term => {
    if (/^[a-z0-9]/.test(term)) return previous.includes(term);
    for (let i = 0; i + 2 <= term.length; i++) {
      const pair = term.slice(i, i + 2);
      if (!/^(?:今天|明天|昨天|那个|这个|可以|什么|我们|可能|现在|还是|一下|怎么|想要|之前|刚刚|时候)$/.test(pair) && previous.includes(pair)) return true;
    }
    return false;
  });
}
