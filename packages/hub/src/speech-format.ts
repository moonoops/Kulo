import type { SpeechSegment } from "@kulo/protocol";
import type { AssistantMessage } from "@earendil-works/pi-ai";

const OPEN = "<messages/>";
const NEXT = "<message_break/>";
const FIRST_LINE = /^<messages\/>[ \t]*\r?\n/;
const guarded = /(?:审批|批准|授权|确认操作|高风险|不可撤销|警告|紧急|危险|付款|转账|验证码|私钥|敏感|审批单|密码|附件|下载|已完成|已交付|已提交|已发送|[［[]COORDINATOR|(?:^|\s)(?:risk|warning|danger|confirm|approval|authorize|payment|irreversible|urgent|attached|delivered|completed|password)\b)/iu;
const task = /(?:报告|方案|合同|交付|汇款|账单|预约|帮我(?:查|找|写|跑|做|搜|订|改|发|生成|跟进|处理)|请(?:查|找|写|做|搜|订|发送|生成|整理|总结|执行|导出)|(?:任务|项目|代码|变更|会议|订单|文件|文档)(?:状态|结果|进度|清单|摘要)|(?:^|\s)(?:report|proposal|contract|receipt|book|schedule|export|invoice|summari[sz]e|deploy|upload|download)\b)/iu;
const formatted = /[\n\r`|<>]|(?:\*{2}|_{2}|~~|\]\(|https?:\/\/|(?:^|\s)[-+*#]\s|^(?:\d+|[一二三四五六七八九十]+)[.、）)]\s*|^\{.*\}$)/u;
const literal = /<message(?:s|_break)\/>/;

/** This is a wire format only for a model's final, casual reply. Never parse stored history. */
export function speechGuide(english: boolean, progress?: "builtin" | "external"): string {
  const tip = english
    ? "Only for 2–3 independent short chat messages, start with <messages/> and separate with <message_break/>, each marker alone on a line. Otherwise use normal text."
    : "仅闲聊可分2–3条独立短句。分条时首行<messages/>，条间单独一行<message_break/>。其余直接答。";
  if (!progress) return tip;
  const tool = progress === "builtin" ? "kulo_report_progress" : "kulo_present(action=report_progress)";
  return tip + (english
    ? `\nUse ${tool} for real progress worth sharing now per user preferences. Quote this turn’s public web fact in evidence and text (lead-in OK). Continue.`
    : `\n按用户偏好和语境判断，实质进展值得现在说才用 ${tool}。evidence 用本轮公开网页原句，text 可加口语过渡，发完继续。`);
}

export function speechText(message: Pick<AssistantMessage, "content">): string {
  return message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("");
}

export function holdsSpeechPrefix(text: string): boolean {
  const head = text.trimStart();
  return OPEN.startsWith(head) || FIRST_LINE.test(head) || /^<messages\/>[ \t]*\r?$/.test(head);
}

export function declaresSpeech(text: string) { return FIRST_LINE.test(text.trimStart()); }
export function requestsLiteralSpeech(text: string) { return literal.test(text); }
export function allowsSpeechInput(text: string): boolean {
  return !!text.trim() && !literal.test(text) && !guarded.test(text) && !task.test(text)
    && !/(?:只(?:说|用|要|回|发)(?:我)?(?:一|1)(?:条|句)|不(?:要|用)?分(?:开|条)|原样|逐字|代码|单条|一条(?:消息|回复)|\b(?:verbatim|literal|exactly|single (?:reply|message)|one (?:reply|message))\b)/iu.test(text);
}

export type SpeechText = { first: string; tail: string[] };
/** A malformed or ineligible declared answer keeps every word. Fenced examples remain literal. */
export function parseSpeech(text: string, eligible: boolean, verbatim = false): SpeechText {
  const src = text.trimStart();
  if (verbatim || !declaresSpeech(src)) return { first: text, tail: [] };
  let fence = "", part = "";
  const parts: string[] = [];
  for (const line of src.replace(FIRST_LINE, "").split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) fence = fence ? "" : marker;
    if (!fence && line.trimEnd() === NEXT) {
      if (part.trim()) parts.push(part.trim());
      part = "";
    } else part += line + "\n";
  }
  if (part.trim()) parts.push(part.trim());
  const full = parts.join("\n\n");
  if (!eligible || parts.length < 2 || full.length > 600 || [...full].length > 300 ||
      parts.some(p => guarded.test(p) || task.test(p) || formatted.test(p))) return { first: full, tail: [] };
  return { first: parts[0]!, tail: parts.length > 3 ? [parts[1]!, parts.slice(2).join("\n")] : parts.slice(1) };
}

export function readSpeech(input: unknown): SpeechSegment | undefined {
  const speech = (input as { speech?: SpeechSegment } | undefined)?.speech;
  if (!speech || !["reply", "progress", "result", "followup"].includes(speech.kind)
      || typeof speech.groupId !== "string" || !speech.groupId || speech.groupId.length > 180
      || !Number.isSafeInteger(speech.index) || speech.index < 0 || speech.index > 2) return;
  return { groupId: speech.groupId, index: speech.index, kind: speech.kind };
}
