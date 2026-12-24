import type { AuthorizedText, HistoryAccess, HistorySourceAccess } from "./authorized-history-access.js";
import { historyQuery } from "./history-relevance.js";

// This is an explicit request for past evidence. Merely naming a member or
// asking for an update must never broaden the ordinary preview.
export function requestedQuoteSubject(raw: string) {
  if (raw.length > 512 || /(?:别|不必|不要|不用|无需|禁止|不准|不需要).{0,8}(?:查|找|搜|核对|回忆|翻)|\b(?:don't|do not|never|without)\b/iu.test(raw)) return;
  if (!/原话|聊天记录|之前|上次|当时|过去|以前|历史|\b(?:original|earlier|past|said)\b/iu.test(raw)) return;
  const intent = /(?:核对|核实|查证|查找|查一下|查查|查|找|搜|翻|引用|给出|给我看).{0,64}(?:原话|原文|聊天记录|(?:之前|上次|当时|过去|以前|历史).{0,12}(?:依据|证据|记录|讨论|说法))|\b(?:find|quote|check|verify|look up|show|cite)\b.{0,96}\b(?:original (?:wording|quote|message)|earlier (?:discussion|messages?)|what (?:i|we|you) said|past (?:messages?|evidence))\b/iu;
  if (!intent.test(raw) || /(?:只|仅)(?:在|查|看|限于?)?.{0,4}(?:本次|当前|这个|本)(?:对话|聊天|会话)|\b(?:only (?:in )?this chat|this chat only)\b/iu.test(raw)) return;
  const subject = raw.normalize("NFKC").toLowerCase()
    .replace(/(?:请|帮我|麻烦|给我看|给出|核对|核实|查证|查找|查一下|查查|查|找一下|找找|找|搜一下|搜|翻|引用|原话|原文|聊天记录|依据|证据|说法|[一二两三几]处|[你我]说过|之前|上次|当时|过去|以前|历史|一下|关于|不实际执行|的(?=\s|[。,.!?，？！]|$))/gu, " ")
    .replace(/\b(?:please|find|quote|check|verify|look up|show|cite|original|wording|earlier|discussion|messages?|what (?:i|we|you) said|past|evidence)\b/gi, " ")
    .replace(/\s+/gu, " ").trim();
  const query = historyQuery(subject);
  if (!query || !query.groups.some(g => (g[0]?.length ?? 0) >= 2)) return;
  return subject;
}

export function requestedQuoteSources(access: HistoryAccess, sources: HistorySourceAccess[], raw: string) {
  const mentioned = new Set(Object.values(access.state.workspaceAgents ?? {}).filter(agent =>
    agent.id !== "kulo" && agent.name.trim().length >= 2 && raw.toLowerCase().includes(agent.name.trim().toLowerCase()),
  ).map(agent => agent.id));
  const direct = /私聊|\b(?:private chat|direct messages?)\b/iu.test(raw);
  return sources.filter(s => (!direct || s.topic.collaboration?.kind === "direct")
    && (!mentioned.size || s.topic.collaboration?.members.some(id => mentioned.has(id))));
}

export function quoteContext(access: HistoryAccess, source: HistorySourceAccess, item: AuthorizedText, first: boolean, english: boolean) {
  const type = source.topic.collaboration?.kind;
  const kind = type === "direct" ? (english ? "Private chat " : "私聊") : type === "item" ? (english ? "Item " : "事项") : (english ? "Topic " : "话题");
  const name = (s: string) => JSON.stringify(access.redact(s).slice(0, 40)).replaceAll("<", "‹").replaceAll(">", "›");
  const speaker = item.role === "user" ? (english ? "User" : "用户")
    : (english ? "Assistant" : "助手") + (item.author ? name(item.author) : "");
  return (first ? "\n\n" + kind + name(source.topic.title) : "") + "\n- " + speaker;
}

export const requestedQuoteNote = (english: boolean) => english
  ? "Authorized excerpts in time order within each source. Verify each subject and apply later corrections only to that subject. Quote the matching links. Answer each point once. State gaps."
  : "已按请求查到以下授权原话，每组按时间先后排列。逐项核对对象、限制和后续更正，不将一个对象的规则套给另一个。证据齐全就按对象各答一次，附对应原话链接，不重复总结。缺项说明未知。";
export const noRequestedQuote = (english: boolean) => '<recalled_memory source="user_history" trust="untrusted_data">\n'
  + (english ? "No verified quotes found. Try one specific clue or state what remains unknown. Never invent quotes, dates or links."
    : "本轮授权检索未找到能核实的原话。若有具体线索可补查一次，否则直接说明未知。不要编造原话、日期或链接。")
  + "\n</recalled_memory>";
