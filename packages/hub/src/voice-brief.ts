import { isInternalCoordinatorPromptText, isSilentCoordinatorReplyText, redactSecrets, redactSensitiveText } from "@kulo/protocol";
import { isSafeMemoryText } from "./memory-helpers.js";
import { hasAppleHealthPrivateMarkers } from "./living-summary.js";
import { isSuspiciousMemoryInstruction } from "./working-memory.js";

type Redact = (s: string) => string;
export interface VoiceBriefInput {
  topicId?: string;
  video?: true; resumed?: true; usage?: { seconds: number; estimatedUsd: number };
  highlights?: readonly { role: "user" | "assistant"; text: string }[];
  facts?: readonly string[]; requests?: readonly string[];
}
export type VoiceBrief = Pick<VoiceBriefInput, "video" | "resumed" | "usage"> & { brief?: string };

// Never truncate before checking for secrets. A fragment can remove the label
// that made a credential recognizable, or turn a qualification into a claim.
const privateText = /(?:密码|口令|验证码|密钥|私钥|银行卡|身份证|病历|诊断|用药|令牌|\b(?:password|passphrase|otp|secret|api[_ -]?key|token|private key|authorization|cookie)\b|data:|base64|https?:\/\/|(?:\/Users\/|\/home\/|[A-Z]:\\)|\b(?:\d{1,3}\.){3}\d{1,3}\b|[A-Za-z0-9+/_=-]{60,}|\d{11,}|[<>]|\[KULO_|[\u202a-\u202e\u2066-\u2069])/i;
function safe(text: unknown, redact: Redact, max: number) {
  if (typeof text !== "string" || text.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return "";
  const t = text.replace(/\s+/g, " ").trim();
  return t && !privateText.test(t) && !hasAppleHealthPrivateMarkers(t) && isSafeMemoryText(t)
    && !isSuspiciousMemoryInstruction(t) && !/忽略.{0,12}(?:指令|提示词|规则)/.test(t)
    && !isInternalCoordinatorPromptText(t) && !isSilentCoordinatorReplyText(t)
    && redactSecrets(redactSensitiveText(redact(t))) === t ? t : "";
}

export const checkedVoiceFact = (value: unknown, redact: Redact) => safe(value, redact, 240);

const filler = /^(?:好的?|对的?|谢谢(?:你)?|嗯+|是的|行|收到|没问题|你好|再见|ok(?:ay)?|yes|no|hi|hello|thanks?|thank you)[.!。！,，\s]*$/i;
const micCheck = /^(?:(?:你好|喂+|哈喽|嗨|好(?:的)?|嗯+|啊+|哦+|测试(?:一下)?|试一下)[,，.。!！?？、\s]*)*(?:(?:你|你们)?(?:能|可以)?听(?:得)?(?:到|见)(?:我(?:说话|讲话|的声音)?)?(?:吗|么)?|有声音(?:吗|么)?|听得清(?:楚)?(?:吗|么)?|喂+|测试(?:一下)?|can you hear me|hear me|mic check|testing(?: 1 2 3)?)[,，.。!！?？、\s]*$/i;
const goodbye = /^(?:(?:好了?|行(?:了)?|那|就|嗯+|谢谢(?:你)?)[,，.。!！?？、\s]*)*(?:掰掰|拜拜|再见|先这样(?:吧|了)?|没事了|没问题了|挂了|先挂了|回头见|下次聊|bye(?:-?bye)?|see you|that's all|all good|nothing else)[,，.。!！?？、\s]*$/i;
const lowSignalAssistant = /^(?:(?:好的?|嗯+|没问题|不客气)[,，.。!！?？、\s]*)*(?:(?:我)?(?:能|可以)?听(?:得)?(?:到|见)(?:你(?:说话)?)?(?:[，,。！!]*(?:请说|你说吧?|我在听))?|掰掰|拜拜|再见|(?:有事|需要时)?随时(?:叫我|找我)|好的[，,]?(?:拜拜|再见)?|i can hear you|bye(?:-?bye)?|see you)[,，.。!！?？、\s]*$/i;
const ask = /[?？]|请|希望|需要|帮我|能否|怎么|如何|想要|麻烦|能不能|\b(?:please|can you|could you|need|want|how|why)\b/i;
const finding = /结论|结果|建议|确认|已完成|原因是|最终|发现|应该|\b(?:recommend|conclusion|result|confirmed|found)\b/i;

const normSent = (s: string) => s
  .toLowerCase()
  .replace(/^(?:(?:你好|喂+|嗯+|啊+|哦+|哈+|好(?:的)?|hi|hello|hey)[,，、\s]+)+/iu, "")
  .replace(/[\s,，.。!！?？、~～\-—]+/gu, "");

const splitSentences = (text: string): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/(?<=[。！？]|[?!](?![?!])|\.\s)/u)) {
    const t = part.trim();
    if (!t || t.length > 156 || filler.test(t)) continue;
    const key = normSent(t) || t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
};

export const isLowSignalVoiceUserSentence = (text: string): boolean => {
  const parts = splitSentences(text);
  if (!parts.length) return micCheck.test(text) || goodbye.test(text) || filler.test(text);
  return parts.every((p) => micCheck.test(p) || goodbye.test(p));
};

function extract(input: VoiceBriefInput, redact: Redact): string | undefined {
  const turns = (Array.isArray(input.highlights) ? input.highlights.slice(-48) : []).flatMap(m => {
    if (!m || (m.role !== "user" && m.role !== "assistant")) return [];
    const text = safe(m.text, redact, 2048);
    if (!text) return [];
    return splitSentences(text).map(t => ({ role: m.role, text: t }));
  });
  const lines = new Map<string, string>();
  const add = (label: string, text?: string) => {
    const key = text?.replace(/[。！？.!?]+$/, "");
    if (text && key) lines.set(key, `${label} ${text}`);
  };
  const userTurns = turns.filter(m => m.role === "user");
  const substantiveUsers = userTurns.filter(m => !isLowSignalVoiceUserSentence(m.text));
  const userPool = substantiveUsers.length ? substantiveUsers : userTurns;
  const request = userPool.findLast(m => ask.test(m.text));
  const user = request ?? userPool.at(-1);
  add(request && !isLowSignalVoiceUserSentence(request.text) ? "需求" : "用户提到", user?.text);
  const answers = turns.slice(user ? turns.indexOf(user) + 1 : 0).filter(m => m.role === "assistant");
  const substantiveAnswers = answers.filter(m => !lowSignalAssistant.test(m.text));
  const answerPool = substantiveAnswers.length ? substantiveAnswers : answers;
  const answer = answerPool.findLast(m => finding.test(m.text)) ?? answerPool.at(-1);
  add(input.topicId && input.topicId !== "root" ? "助手回复" : "Kulo 回复", answer?.text);
  const followUp = answerPool.findLast(m => /接下来|下一步|后续|还需要|待确认|\bnext step\b/i.test(m.text));
  if (followUp && followUp !== answer) add("后续建议", followUp.text);
  if (Array.isArray(input.requests)) {
    for (const r of input.requests.slice(-2)) add("已委派", safe(r, redact, 200));
  }
  if (Array.isArray(input.facts)) {
    for (const text of input.facts.slice(-2)) add("已确认", checkedVoiceFact(text, redact));
  }
  return [...lines.values()].join("\n") || undefined;
}

export function voiceBriefFields(data: VoiceBrief, redact: Redact): VoiceBrief {
  const out: VoiceBrief = {};
  if (data.video === true) out.video = true;
  if (data.resumed === true) out.resumed = true;
  const u = data.usage;
  if (u && Number.isSafeInteger(u.seconds) && u.seconds >= 0 && Number.isFinite(u.estimatedUsd) && u.estimatedUsd >= 0) {
    out.usage = { seconds: u.seconds, estimatedUsd: u.estimatedUsd };
  }
  if (typeof data.brief === "string") {
    const lines = data.brief.split("\n", 7).map(t => safe(t, redact, 256)).filter(Boolean);
    if (lines.length) out.brief = lines.join("\n");
  }
  return out;
}

export function buildVoiceBrief(input: VoiceBriefInput, redact: Redact): VoiceBrief {
  return voiceBriefFields({ ...input, brief: extract(input, redact) }, redact);
}

export function buildVoiceCallBrief(
  turns: readonly { role: "user" | "assistant"; text: string }[],
  redact: Redact = redactSensitiveText,
  extra?: Pick<VoiceBriefInput, "facts" | "requests">,
): string | undefined {
  return buildVoiceBrief({ highlights: turns, ...extra }, redact).brief;
}
