import { asksAboutHistory } from "./history-relevance.js";
import { compactionIntent } from "./history-questions.js";
import { isChitchatRecallQuery } from "./memory-text-tokens.js";

// Compaction recovery is deliberately stricter than ordinary memory recall.
// It runs in the foreground request path, so a routine acknowledgement or
// continuation must never cause a history-index lookup.
const historicalQuestion = /(?:为什么|为何|为啥|原因(?:是|呢|是什么)?|理由(?:是|呢|是什么)?|条件(?:是|呢|是什么)?|(?:取消|改口|撤回|改期|更正).{0,16}(?:吗|没|没有)|(?:还要|仍然|是否).{0,16}(?:吗|没|没有|[?]|？)|\b(?:why|what was the reason|was .* cancelled|did .* change|what condition)\b)/iu;

/** Return true only when hidden pre-compaction user text can answer this turn. */
export function shouldRecallCompactedEvidence(raw: string): boolean {
  const text = raw.trim();
  if (!text || isChitchatRecallQuery(text)) return false;
  const intent = compactionIntent(text);
  if (intent.declined) return false;
  const asking = intent.question || historicalQuestion.test(text) || asksAboutHistory(text, false);
  if (asking && intent.past && (intent.cause || intent.change || intent.condition)) return true;
  if (asksAboutHistory(text, false)) return true;

  // Preserve the normal continuation flow after a compaction, while keeping
  // bare "继续" and acknowledgements on the zero-work path.
  if (/^(?:继续|接着|沿用|照此|按这个|用之前|按原方案)(?:排版|处理|核对|整理|完成|推进|执行|做|写|改|看|检查|使用|保留|安排|部署).{0,80}$/u.test(text)) return true;
  if (/(?:沿用|按之前|按照(?:原|上次)|保留(?:原来|之前)|旧决定|当前决定|改口|取消|撤回|为什么|理由|原因|条件|依赖|排期|预算|待办|哪天|哪一)/u.test(text)
    && (intent.cause || intent.change || intent.condition || intent.past || intent.question)) return true;
  return false;
}
