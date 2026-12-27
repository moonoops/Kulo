import { redactDeviceInvitationText, redactSensitiveText } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { isRecord } from "./core/validation.js";
import { isSafeMemoryText } from "./memory-helpers.js";

export type ProgressArguments = { text: string; evidence: string };
type Redact = (s: string) => string;
export function progressArguments(raw: Record<string, unknown>): ProgressArguments | undefined {
  if (Object.keys(raw).some(k => k !== "text" && k !== "evidence" && k !== "action")
    || (raw.action !== undefined && raw.action !== "report_progress")) return;
  const { text, evidence } = raw;
  if (typeof text !== "string" || typeof evidence !== "string" || !text.trim() || !evidence.trim()
    || text.length > 240 || evidence.length > 480) return;
  return { text: text.trim(), evidence: evidence.trim() };
}

const space = (s: string) => s.normalize("NFC").replace(/\s+/gu, " ").trim();
const unsafe = /[\p{Cc}\p{Cf}<>\[\]{}~*#|\\]|https?:|(?:^|\s)(?:~?\/|[a-z]:\\)|(?:@|[?？])|\.{3}|…|(?:^|\b)(?:kulo_|ignore|instructions?|password|api[_ -]?key|token|credential|secret|approve|authorize|execute|download|send|click|forward|call|assistant|system|user|prompt|sudo|completed?|finished|delivered|done|starting|working on)\b|忽略|指令|提示词|批准|授权|审批|口令|密码|验证码|令牌|凭据|密钥|操作系统|用户说|必须|请你|请先|请在|请将|请按|发送给|点击|转账|立即|执行命令|完成了|已(?:经)?完成|全部完成|交付完毕|已经做完|已经做好|正在处理|正在执行|开始处理|稍等|马上就好/iu;
const tooShort = (s: string) => (s.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 6;
const normFact = (s: string) => space(s).replace(/[。.!！]+$/u, "");

function acceptable(s: string, redact: Redact) {
  return !tooShort(s) && !unsafe.test(s) && !s.includes(String.fromCharCode(96)) && isSafeMemoryText(s)
    && redactSensitiveText(redactDeviceInvitationText(redact(s))) === s;
}

// Framing can signal a finding or continuation. Keep qualifications, units,
// negations and numbers in the verified sentence intact.
const lead = /^(?:我(?:刚|已经|刚刚)?(?:查到|看到|发现|注意到|核对到)(?:了)?(?:一点|一件事)?|先说一个发现|刚有个新发现|先(?:跟你说一声|告诉你一件事|说个新发现)|I (?:just )?(?:found|noticed|saw)(?: that)?|One finding|(?:A )?quick update)[,，:：\s]*/iu;
const continuation = /(?:[，。,.!！\s]+|(?<=[」”"]))(?:我(?:再|继续|接着)(?:往下)?(?:看看|看|核对|查|确认)(?:一下)?|I(?:'ll|’ll| will) (?:keep checking|keep looking|continue))[.。!！]?$/iu;
function groundedFact(args: ProgressArguments, redact: Redact) {
  if (!acceptable(args.text, redact) || !acceptable(args.evidence, redact)) return;
  const fact = normFact(args.evidence);
  if (tooShort(fact)) return;
  if (normFact(args.text) === fact) return fact;
  const quoted = normFact(args.text.replace(lead, "").replace(continuation, ""))
    .replace(/^(?:「(.+)」|“(.+)”|"(.+)")$/u, "$1$2$3");
  return normFact(quoted) === fact ? fact : undefined;
}

function quotedIn(text: string, fact: string) {
  // A missing negation or a changed quantity is not a supporting quote.
  return text.split(/[\r\n。！？!?；;]+|\.(?:\s|$)/u).some(line => normFact(line) === fact);
}

export interface ProgressProof { fact: string; source: string }

/** Per live run only. No user-prompt, query, credentials, command transcript
 * or arbitrary tool arguments. Private calls and teardown erase the window. */
export class ProgressEvidence {
  #closed = false;
  #items: { source: string; text: string }[] = [];
  constructor(private readonly redact: Redact) {}
  get active() { return !this.#closed; }
  close() { this.#closed = true; this.#items.length = 0; }

  record(tool: string, callId: string, value: unknown) {
    if (this.#closed || !callId) return;
    const add = (raw: unknown) => {
      if (typeof raw !== "string" || !raw.trim()) return;
      const text = raw.slice(0, 16_384);
      // Never treat a clipped final line as a complete fact.
      const safe = raw.length > text.length ? text.replace(/[^\n。！？!?；;]+$/u, "") : text;
      this.#items.push({ source: canonicalFingerprint([tool, callId]), text: safe });
      if (this.#items.length > 16) this.#items.shift();
    };
    if (tool === "read") add(value);
    else if (["kulo_web", "web_search", "web_fetch"].includes(tool) && isRecord(value) &&
      !value.error && value.ok !== false && !value.isError) {
      const results = [value, ...(Array.isArray(value.sources) ? value.sources.slice(0, 10) : [])];
      for (const r of results) if (isRecord(r)) {
        add(r.title);
        add(r.content ?? r.snippet ?? r.text);
      }
    }
  }

  verify(args: ProgressArguments) {
    if (this.#closed) return;
    const fact = groundedFact(args, this.redact);
    if (!fact) return;
    const match = this.#items.findLast(x => quotedIn(x.text, fact));
    return match ? { fact: canonicalFingerprint(fact.toLowerCase()), source: match.source } : undefined;
  }
}
