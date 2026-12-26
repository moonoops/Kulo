import { normalizeHistory } from "./history-ranking.js";
import { historyQuery, type HistoryQuery } from "./history-relevance.js";

const cause = /为什么|为何|为啥|理由|缘由|原因|依据是什么|\b(?:why|reasons?|rationale)\b/iu;
const change = /取消|撤回|撤销|作废|改口|改期|更正|变更|还(?:要|需要|会)?[办做去用]|仍(?:要|需|然)?[办做去用]|改[成为到用]|推迟|延期|调整[到为]|\b(?:cancel(?:l?ed|lation)?|rescheduled|withdrawn|retracted|change[ds]?|called off|postponed|still (?:on|valid|going ahead))\b/iu;
const condition = /条件|例外|前提|什么情况下|哪种情况|\b(?:conditions?|exceptions?|prerequisites?|under what circumstances)\b/iu;
const past = /原来|原先|最终|最初|最早|之前|上次|当时|后来|曾经|当前|核对|回顾|还记得|我们|这次|本次|\b(?:original|previously|earlier|we|our|my|before|then|still|agreed)\b/iu;
const declineZh = /(?:别|不必|不要|不许|不用|无需|禁止|不准|不需要|勿)(?:再|去|主动|使用|动用|读取|翻阅|搜索|检索|查阅|参考|回顾|依赖|从|根据|看|翻|查|搜|找|读|用|调取|调用|我的|任何|本次|本|之前的|以前的|过往的|旧的?){0,5}(?:历史|记忆|回忆|聊天记录|对话记录|过往对话|过去的?对话|旧对话|旧记录|之前的?(?:消息|对话|聊天))/u;
const declineEn = /\b(?:don['’]t|do not|never|without|avoid)\s+(?:(?:use|using|consult|consulting|search|searching|check|checking|retrieve|read|reading|look (?:at|up)|refer to|access|accessing|my|the|our|any|chat|conversation|message)\s+){0,5}(?:memory|memories|history|recall|(?:past|previous|prior|old|earlier) (?:messages?|conversations?|chats?))\b/iu;
const question = /[?？]|哪[里种个]|是否|什么|多少|怎么|核对|核实|回顾|\b(?:what|which|how|when|whether|verify|recap)\b/iu;
const contexts = {
  change: /取消|撤回|撤销|作废|改[到为成用期]|更正|不再|停办|延期|失效|推迟|\b(?:cancel\w*|withdrawn|changed|instead|postponed|called off|rescheduled)\b/iu,
  cause: /因为|由于|原因|理由|以免|避免|防止|为了|担心|所以|导致|\b(?:because|avoid|so that|due to|reason|since|to prevent)\b/iu,
  condition: /条件|仅在|只有|同时|除非|如果|才[能可改]|一旦|前提|\b(?:when|if|unless|except|only|requires?)\b/iu,
};
const generic = /^(?:原因|条件|理由|例外|前提|具体|触发|不要|不能|更正|原来|没有|改口|改期|改[到成为用]|地[点址]|我们|取消|哪个|什么|为什|为何|选择|决定|是否|why|reasons?|conditions?|change[ds]?|cancel(?:l?ed)?|which|where|who|choose|chose|moved?|only|under)$/iu;
export const declinesHistory = (raw: string) => declineZh.test(raw) || declineEn.test(raw);

export function compactionIntent(raw: string) {
  return {
    declined: declinesHistory(raw), cause: cause.test(raw), change: change.test(raw),
    condition: condition.test(raw), past: past.test(raw), question: question.test(raw),
  };
}

export type HistoryQuestion = { kind: keyof typeof contexts; query: HistoryQuery };

/** Only past decisions in a compound question merit a second local lookup.
 * Separate the clauses before the whole-query tokenizer reaches its word cap. */
export function historyQuestions(raw: string): HistoryQuestion[] | undefined {
  if (raw.length < 12 || raw.length > 4096 || !question.test(raw) || !past.test(raw)
    || (!cause.test(raw) && !change.test(raw) && !condition.test(raw)) || declinesHistory(raw)
    || /忘掉|忘记|记住|记下|\bforget\b/iu.test(raw)) return;
  const parts = raw.split(/[，,。？?;；\n]+|\band (?=why\b|what\b|when\b|which\b|how\b|did\b)/iu).map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) return;
  const result: HistoryQuestion[] = [];
  for (const part of parts) {
    const kind = change.test(part) ? "change" : cause.test(part) ? "cause" : condition.test(part) ? "condition" : undefined;
    if (!kind || part.length > 180) continue;
    const query = historyQuery(normalizeHistory(part));
    if (!query || query.reply || !query.groups.some(g => !generic.test(g[0]!))) continue;
    result.push({ kind, query });
    if (result.length === 4) break;
  }
  return result.length > 1 || (result.length && parts.length > 3 && parts.filter(p => question.test(p)).length >= 2) ? result : undefined;
}

/** An attribute or a question word by itself cannot identify a source.
 * Do not resurrect an old schedule as evidence that a cancellation happened. */
export function questionMatch({ query, kind }: HistoryQuestion, excerpt: string) {
  const text = normalizeHistory(excerpt);
  const cue = contexts[kind].test(text);
  if (kind === "change" && !cue) return 0;
  let count = 0;
  for (const group of query.groups) {
    if (!generic.test(group[0]!) && group.some(term => text.includes(term))) count++;
  }
  if (!count || (!cue && count < 2)) return 0;
  return count + Number(cue) * 2;
}
