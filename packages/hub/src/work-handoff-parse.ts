import { UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord } from "./core/validation.js";
import {
  CoordinatorEventEntry, isLegacyInternalUserEntry, MediaRelayEntry,
  WorkerRecoveryEntry, WorkerRelayEntry, WorkerWatchdogEntry,
  type KuloDurableState,
} from "./state.js";

export type WorkTransferMode = "supervisor" | "owner";

export interface KnownWorkTransferTarget {
  kind: "ticket" | "goal" | "topic";
  id: string;
  topicId: string;
  ownerId?: string;
  title?: string;
  secondaryText?: string;
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function extractUserEntryPlainText(e: EntryRecord): string {
  if (KuloUserEntry.is(e)) return typeof e.data.text === "string" ? e.data.text : "";
  const d = asRecord(e.data);
  if (typeof d?.text === "string") return d.text;
  if (UserEntry.is(e)) {
    const content = (e.model?.[0] as { content?: unknown } | undefined)?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((p) => (asRecord(p)?.type === "text" && typeof asRecord(p)?.text === "string" ? String(asRecord(p)!.text) : ""))
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

export function isAutomaticScheduleTurnEntry(e: EntryRecord): boolean {
  if (
    CoordinatorEventEntry.is(e) || WorkerRelayEntry.is(e) || WorkerRecoveryEntry.is(e)
    || WorkerWatchdogEntry.is(e) || MediaRelayEntry.is(e) || isLegacyInternalUserEntry(e)
    || e.kind === "kulo.ui.action"
  ) {
    return true;
  }
  const data = asRecord(e.data);
  if (typeof data?.requestId === "string" && data.requestId.startsWith("kulo:")) return true;
  return (KuloUserEntry.is(e) || UserEntry.is(e))
    && extractUserEntryPlainText(e).trimStart().startsWith('{"type":"kulo.ui.action"');
}

export function isNaturalForegroundUserTurnEntries(entries: readonly EntryRecord[]): boolean {
  if (!entries.length) return false;
  let sawNaturalUser = false;
  for (const e of entries) {
    if (isAutomaticScheduleTurnEntry(e)) return false;
    if (KuloUserEntry.is(e) || UserEntry.is(e) || e.kind === "kulo.voice.delegation") sawNaturalUser = true;
  }
  return sawNaturalUser;
}

export function classifyExplicitWorkTransferText(rawText: string): WorkTransferMode | null {
  const clean = rawText.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ")
    .replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/[“「『"][^”」』"]*[”」』"]/g, " ").trim();
  if (!clean || /(?:不要|别|不用|无需|不必|不是|是否|要不要|\b(?:do not|don't|never|should)\b).{0,12}(?:接手|接管|转交|移交|盯|跟进|监督|\b(?:take over|supervise|follow up)\b)/iu.test(clean)) {
    return null;
  }
  if (/(?:接手|接管|全权负责|(?:转交给?|移交给?|交由|改由).{0,16}(?:负责|处理|管|接)|\b(?:take\s+over|hand\s+over|transfer\s+ownership|you\s+own)\b)/iu.test(clean)) return "owner";
  if (/(?:帮我盯|盯着|盯一下|盯紧|盯好|帮我跟进|持续跟进|帮我监督|监督一下|\b(?:keep\s+an\s+eye\s+on|follow\s+up\s+on|supervise|monitor\s+this)\b)/iu.test(clean)) return "supervisor";
  return null;
}

export function hasExplicitProactivePreferenceWriteIntent(rawText: string): boolean {
  const clean = rawText.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ")
    .replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/[“「『"][^”」』"]*[”」』"]/g, " TOPIC ").trim();
  if (!clean) return false;
  if (/(?:不要|别|不用|无需|禁止|\b(?:do not|don't|never)\b)\s*(?:改|修改|更新|动|调整|写入|回滚|\b(?:change|update|modify|edit|write|touch)\b).{0,12}(?:偏好|免打扰|静默|勿扰|提醒设置|preferences?|quiet\s+hours?|\bdnd\b)/iu.test(clean)) {
    return false;
  }
  return /(?:免打扰|勿扰|静默(?:时段|期|偏好|设置|时间)?|安静时段|主动提醒偏好|提醒偏好|通知偏好|打扰偏好|proactive[- ]preferences(?:\.md)?|(?:proactive|reminder|notification)\s+preferences?|quiet\s+hours?|do\s+not\s+disturb|\bdnd\b)/iu.test(clean)
    || /(?:以后|之后|今后|再也|从现在起)?\s*(?:别(?:再)?|不要(?:再)?|不再|暂停|关闭|取消|停止|开启|打开|恢复|退订|屏蔽).{0,18}(?:主动|自发)?(?:提醒|打扰|推送|通知|早报|晨报)/iu.test(clean)
    || /(?:\d{1,2}\s*(?:[:：]\d{2}|点|时)).{0,20}(?:别打扰|不要打扰|别提醒|不要提醒|免打扰|静默|勿扰|留到早)/iu.test(clean)
    || /(?:早报|晨报|morning\s+brief(?:ing)?s?).{0,12}(?:关闭|取消|不要|停止|别发|暂停|开启|恢复|disable|enable|turn\s+off|turn\s+on|stop|pause)/iu.test(clean)
    || /(?:回滚|恢复|撤回|还原).{0,16}(?:偏好|免打扰|静默|提醒|设置)|(?:roll\s*back|restore|revert).{0,24}(?:preferences?|quiet\s+hours?|reminders?)/iu.test(clean)
    || /\b(?:mute|unsubscribe|stop\s+reminding|don't\s+remind|do\s+not\s+remind|no\s+(?:more\s+)?(?:proactive\s+)?reminders?|disable\s+(?:all\s+)?(?:proactive|unrequested|morning))\b/iu.test(clean);
}

const GENERIC_TITLE_STOPWORDS = new Set([
  "任务", "工单", "目标", "项目", "话题", "会话", "对话", "私聊", "群聊", "进行", "工作", "事项", "处理",
  "待处理", "进行中", "未完成", "已完成", "待办", "阻塞", "受阻", "紧急", "现有", "这项", "这件", "那项", "故障", "排查", "解决",
  "负责", "接手", "接管", "转交", "移交", "跟进", "监督", "帮我", "帮忙", "协助", "配合", "麻烦", "拜托",
  "尽快", "优先", "抓紧", "立即", "马上", "立刻", "安排", "尽快安排", "优先处理", "优先安排", "尽快处理",
  "这个", "这张", "那个", "那张", "当前", "目前", "手头", "问题", "进度", "情况", "状态",
  "ticket", "task", "goal", "topic", "work", "current", "urgent", "priority", "pending", "blocked", "todo", "unfinished", "completed",
]);

const SCHEDULING_MODIFIERS_RE = /(?:尽快安排|优先安排|优先处理|尽快处理|抓紧安排|抓紧处理|立即处理|马上处理|紧急处理|立刻安排|安排一下|尽快|马上|立即|立刻|抓紧|优先|紧急|及时)/gu;
const STATUS_AND_DEICTIC_MODIFIERS_RE = /(?:待处理|待办|待解决|待确认|待审核|待跟进|进行中|处理中|执行中|推进中|未完成|未处理|未解决|已完成|已处理|阻塞中?|受阻|挂起|暂停|紧急|加急|当前|现有|目前|手头(?:上|的)?|这项|这件|这条|这个|这张|那项|那件|那条|那个|那张|该项|此项|\b(?:pending|in[- ]progress|unfinished|completed|todo|blocked|urgent|current|existing)\b)/giu;
const GENERIC_ONLY_CORE_RE = /^(?:待处理|待办|待解决|待确认|进行中|未完成|已完成|阻塞|受阻|紧急|当前|现有|目前|手头|这项|这件|这个|这张|那项|那个|那张|该项|此项|工作|任务|工单|目标|事项|问题|故障|异常|错误|排查|处理|解决|跟进|的|\b(?:pending|in[- ]progress|unfinished|completed|todo|blocked|urgent|current|existing|this|that|work|tasks?|tickets?|goals?|items?|issues?|problems?|faults?|errors?|status|progress)\b|\s)+$/iu;
const TRANSFER_BOILERPLATE_WORDS_RE = /(?:全权负责|持续跟进|帮我监督|监督一下|帮我跟进|帮我盯一下|帮我盯着|帮我盯|盯一下|盯着|盯紧|盯好|转交给|移交给|转交|移交|交由|改由|交给|接手|接管|接下来|从现在起|以后|后续|继续|重新|由你来|由你|你来|你们|帮我|帮忙|协助|配合|麻烦|拜托|负责|处理|跟进|监督|管理|推进|执行|完成|看看|一下|整个|全部|所有|一切|上面|刚才|当前|目前|手头|这个|这张|那个|那张|任务|工单|目标|工作|事项|话题|会话|对话|私聊|群聊|进行|问题|进度|情况|状态)/gu;
const TRANSFER_BOILERPLATE_CHARS_RE = /[请让把将给由你我他她它的了着吧呢吗啊呀哦哈和与及或来去在到对向从跟盯管接此该]/gu;
const TRANSFER_BOILERPLATE_EN_RE = /\b(?:please|kindly|can|could|would|will|you|let|have|make|ask|hand\s+over|transfer\s+ownership|transfer|take\s+over|assign|own|keep\s+an\s+eye\s+on|follow\s+up\s+on|follow\s+up|supervise|monitor|manage|handle|arrange|asap|urgently|priority|immediately|from\s+now\s+on|going\s+forward|next|now|to|on|for|of|in|inside|within|under|the|this|that|entire|whole|all|current|recent|ticket|task|goal|topic|conversation|work|progress|status)\b/giu;
export const SCOPED_IN_TOPIC_LOCATOR_RE = /(?:\btopic:[A-Za-z0-9_.-]+\s*(?:(?:里(?:面|边|头)?|中|内|下(?:面)?|上)\s*的?|[，,：:])?|(?:(?:这个|该|此|当前|目前)?\s*(?:话题|会话|对话|私聊|群聊)\s*(?:(?:里(?:面|边|头)?|中|内|下(?:面)?|上)\s*的?|[，,：:]))|\b(?:in|inside|within|under|from)\s+(?:topic:[A-Za-z0-9_.-]+|(?:this|the|current)\s+(?:topic|conversation|chat|thread))\b)/giu;
const DEICTIC_WORK_RE = /(?:这个|这张|该|此|当前|目前|手头(?:这个|的)?|刚才(?:那个|这个)?|上面(?:那个|这个)?)\s*(?:任务|工单|目标|工作|事项)|\b(?:this|current|the\s+current|that\s+recent)\s+(?:ticket|task|goal|work)\b/iu;
const QUALIFIED_DEICTIC_RE = /(?:这个|这张|该|此|当前|目前|手头(?:的)?)\s*([\p{Script=Han}A-Za-z0-9_-]{2,20}?)\s*(?:任务|工单|目标|工作|事项)/gu;
const PRE_QUALIFIED_DEICTIC_RE = /([\p{Script=Han}A-Za-z0-9_-]{2,24}?)\s*(?:这个|这张|该|此)\s*(?:任务|工单|目标|工作|事项)/gu;

export function stripTransferBoilerplate(raw: string, agentAliases?: readonly string[]): string {
  let rest = raw;
  const allAliases = [...new Set((agentAliases ?? []).map((a) => a.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (allAliases.length) rest = rest.replace(new RegExp(`@?\\s*(?:${allAliases.map(escRe).join("|")})(?![A-Za-z0-9_-])`, "giu"), " ");
  return rest.replace(/@\s*[A-Za-z][A-Za-z0-9_-]*/gu, " ")
    .replace(/(?:转交给?|移交给?|交由|改由|交给|让|请)\s*@?\s*[A-Za-z][A-Za-z0-9_-]*/giu, " ")
    .replace(SCHEDULING_MODIFIERS_RE, " ")
    .replace(TRANSFER_BOILERPLATE_EN_RE, " ")
    .replace(TRANSFER_BOILERPLATE_WORDS_RE, " ")
    .replace(TRANSFER_BOILERPLATE_CHARS_RE, " ");
}

function isValidBusinessCore(core: string): boolean {
  const compactCore = core.replace(/[\s\p{P}\p{S}@]+/gu, "");
  if (!compactCore || GENERIC_TITLE_STOPWORDS.has(compactCore.toLowerCase()) || GENERIC_ONLY_CORE_RE.test(compactCore)) return false;
  const cjkCount = (compactCore.match(/[\p{Script=Han}]/gu) ?? []).length;
  if (cjkCount >= 2) return true;
  return cjkCount === 0 && /[A-Za-z0-9]{4,}/u.test(compactCore);
}

export function normalizeBusinessTitleCore(rawTitle: string, agentAliases?: readonly string[]): string {
  let s = rawTitle.trim();
  if (!s) return "";
  const allAliases = [...new Set((agentAliases ?? []).map((a) => a.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (allAliases.length) s = s.replace(new RegExp(`^(?:@?\\s*(?:${allAliases.map(escRe).join("|")})\\s*[:：的]?\\s*)`, "iu"), "");
  s = s.replace(SCHEDULING_MODIFIERS_RE, " ")
    .replace(STATUS_AND_DEICTIC_MODIFIERS_RE, " ")
    .replace(/(?:全权负责|持续跟进|帮我监督|监督一下|帮我跟进|帮我盯一下|帮我盯着|帮我盯|盯一下|盯着|盯紧|盯好|转交给?|移交给?|交由|改由|交给|接手|接管|帮我|帮忙|协助|配合|麻烦|拜托|负责|跟进|监督)/gu, " ")
    .replace(/\b(?:urgent|priority|asap|please|help\s+me|take\s+over|hand\s+over|follow\s+up\s+on|supervise)\b/giu, " ")
    .replace(/^[请让把将给由你我他她它的在到对向从跟此该\s]+/gu, "")
    .replace(/^(?:这个|这张|这项|那个|那张|那项|当前|目前|现有|手头)\s*/gu, "")
    .replace(/^(?:任务|工单|目标|工作|事项)[：:\s]+/gu, "")
    .replace(/\s*(?:任务|工单|目标|工作|事项)$/gu, "")
    .replace(/(?<=[\p{Script=Han}])\s+(?=[\p{Script=Han}])/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const withoutLeadHandle = s.replace(/^(?:完成|推进|执行|落实|开展|进行|处理)\s*/u, "").trim();
  if (withoutLeadHandle && isValidBusinessCore(withoutLeadHandle)) s = withoutLeadHandle;
  return isValidBusinessCore(s) ? s : "";
}

export function isScopedWorkInTopicPhrase(rawText: string): boolean {
  const noCode = rawText.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ").replace(/(?:^|\n)\s*>[^\n]*/g, " ").trim();
  if (!noCode) return false;
  const topicRefPat = String.raw`(?:\btopic:[A-Za-z0-9_.-]+|(?:话题|会话|对话|私聊|群聊)(?:\s*[#：:]?\s*[A-Za-z0-9_.-]+)?)`;
  if (new RegExp(`${topicRefPat}\\s*(?:里(?:面|边|头)?|中|内|下(?:面)?|上)\\s*的?\\s*(?!(?:全部|所有|一切|整个|整体)(?:\\s*(?:工作|任务|工单|目标|事项))?(?:$|[\\s，。！？,.;!?]))[\\p{Script=Han}A-Za-z0-9“「『"]`, "iu").test(noCode)) {
    return true;
  }
  if (new RegExp(`${topicRefPat}\\s*的\\s*(?!(?:全部|所有|一切|整个|整体|控制权|负责权|管理权|所有权|权限))[\\p{Script=Han}A-Za-z0-9_-]{2,}`, "iu").test(noCode)) {
    return true;
  }
  return /\b(?!(?:all|entire|whole|every)\b)[A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+){0,4}\s+(?:work|task|ticket|goal|item|issue|job)s?\s+(?:in|inside|within|under|from)\s+(?:topic:[A-Za-z0-9_.-]+|(?:this|the|current)\s+(?:topic|conversation|chat|thread))\b/iu.test(noCode);
}

const WHOLE_TOPIC_QUANTIFIER_RE = /(?:(?:里(?:面|边|头)?|中|内|下(?:面)?)\s*的?\s*)?(?:全部|所有|一切|整个|整体)\s*(?:的)?\s*(?:工作|任务|工单|目标|事项|内容)?|(?:控制权|负责权|管理权|所有权)/giu;
const WHOLE_TOPIC_NOUN_RE = /(?:(?:这个|该|整个|此|当前|目前)?\s*(?:话题|会话|对话|私聊|群聊)|\b(?:all\s+(?:the\s+)?(?:work|tasks?|tickets?|goals?|items?)\s+(?:in|of|inside|within|under)\s+)?(?:this|the\s+entire|the\s+whole|current|the\s+current|entire|whole)\s+(?:topic|conversation|chat|thread)\b|\b(?:topic|conversation)\b)/giu;
const WHOLE_TOPIC_BOILERPLATE_WORDS_RE = /(?:全权负责|持续跟进|帮我监督|监督一下|帮我跟进|帮我盯一下|帮我盯着|帮我盯|盯一下|盯着|盯紧|盯好|转交给|移交给|转交|移交|交由|改由|交给|接手|接管|接下来|从现在起|以后|后续|继续|重新|由你来|由你|你来|你们|帮我|帮忙|协助|配合|麻烦|拜托|负责|处理|跟进|监督|管理|推进|执行|完成|看看|一下|整个|整体|全部|所有|一切|当前|目前)/gu;
const WHOLE_TOPIC_BOILERPLATE_EN_RE = /\b(?:please|kindly|can|could|would|will|you|let|have|make|ask|hand\s+over|transfer\s+ownership|transfer|take\s+over|assign|own|keep\s+an\s+eye\s+on|follow\s+up\s+on|follow\s+up|supervise|monitor|manage|handle|arrange|asap|urgently|priority|immediately|from\s+now\s+on|going\s+forward|next|now|to|on|for|of|in|inside|within|under|the|this|that|entire|whole|all|current)\b/giu;
const WHOLE_TOPIC_PHRASE_RE = /(?:(?:接手|接管|全权负责|负责|移交给?|转交给?|交由|改由|交给|盯(?:一下|着|紧|好)?|跟进|监督)\s*(?:这个|该|整个|此|当前)?\s*(?:话题|会话|对话|私聊|群聊)(?:\s*(?:里(?:面)?|中|内)?\s*的?\s*(?:全部|所有|一切|整体)\s*(?:工作|任务|工单|目标|事项)?)?|(?:这个|该|整个|此|当前)\s*(?:话题|会话|对话|私聊|群聊)(?:\s*(?:里(?:面)?|中|内)?\s*的?\s*(?:全部|所有|一切|整体)\s*(?:工作|任务|工单|目标|事项)?)?\s*(?:就|都|全|一并)?\s*(?:(?:由|归|让|请|交由|改由|交给|转交给?|移交给?)\s*(?:@\s*[A-Za-z][A-Za-z0-9_-]*|你)?\s*(?:来|全权)?\s*)?(?:接手|接管|全权负责|负责|移交|转交|盯|跟进|监督)|\b(?:take\s+over|hand\s+over|transfer(?:\s+ownership\s+of)?|supervise|own)\s+(?:(?:all\s+(?:the\s+)?work\s+(?:in|of)\s+)?(?:this|the\s+entire|the\s+whole|current|the\s+current)\s+(?:topic|conversation)|(?:topic|conversation)\b))/giu;

export function hasGenuineWholeTopicTransferIntent(
  rawText: string,
  opts?: { agentAliases?: readonly string[]; explicitTopicId?: string },
): boolean {
  const noCode = rawText.replace(/```[\s\S]*?```/g, " ").replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/`[^`]*`/g, " ").trim();
  if (!noCode || isScopedWorkInTopicPhrase(noCode)) return false;
  if (/[“「『"][^”」』"]*[”」』"]/u.test(noCode)) return false;

  const hasPrefixedTopic = /\btopic:[A-Za-z0-9_.-]+/iu.test(noCode);
  const expTid = opts?.explicitTopicId?.trim();
  const hasExplicitNamedTopic = Boolean(
    expTid && expTid !== "root" && new RegExp(`(?:话题|会话|群聊|私聊|\\btopic\\b)\\s*[#：:]?\\s*${escRe(expTid)}(?![A-Za-z0-9_-])`, "iu").test(noCode),
  );
  const hasNaturalWholeTopic = new RegExp(WHOLE_TOPIC_PHRASE_RE.source, "iu").test(noCode);
  if (!hasPrefixedTopic && !hasExplicitNamedTopic && !hasNaturalWholeTopic) return false;

  let rem = noCode.replace(/\btopic:[A-Za-z0-9_.-]+/giu, " ");
  if (expTid && expTid !== "root") {
    rem = rem.replace(new RegExp(`(?<![A-Za-z0-9_-])${escRe(expTid)}(?![A-Za-z0-9_-])`, "giu"), " ");
  }
  const allAliases = [...new Set((opts?.agentAliases ?? []).map((a) => a.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (allAliases.length) rem = rem.replace(new RegExp(`@?\\s*(?:${allAliases.map(escRe).join("|")})(?![A-Za-z0-9_-])`, "giu"), " ");
  rem = rem
    .replace(/@\s*[A-Za-z][A-Za-z0-9_-]*/gu, " ")
    .replace(/(?:转交给?|移交给?|交由|改由|交给|让|请)\s*@?\s*[A-Za-z][A-Za-z0-9_-]*/giu, " ")
    .replace(WHOLE_TOPIC_QUANTIFIER_RE, " ")
    .replace(WHOLE_TOPIC_NOUN_RE, " ")
    .replace(SCHEDULING_MODIFIERS_RE, " ")
    .replace(WHOLE_TOPIC_BOILERPLATE_EN_RE, " ")
    .replace(WHOLE_TOPIC_BOILERPLATE_WORDS_RE, " ")
    .replace(/[请让把将给由归你我他她它的了着吧呢吗啊呀哦哈和与及或来去在到对向从跟盯管接此该就都全一并]/gu, " ")
    .replace(/[\s\p{P}\p{S}@]+/gu, "");
  return !/[\p{Script=Han}]|[A-Za-z0-9]{2,}/u.test(rem);
}

export function hasUnconflictedDeicticTransferRef(
  rawText: string, opts?: { agentAliases?: readonly string[]; namedOwnerAliases?: readonly string[] },
): boolean {
  const clean = rawText.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ")
    .replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/[“「『"][^”」』"]*[”」』"]/g, " UNMATCHED_QUOTED_TOPIC ").trim();
  if (!clean || clean.includes("UNMATCHED_QUOTED_TOPIC")) return false;
  const ownerAliases = (opts?.namedOwnerAliases ?? []).map((a) => a.trim()).filter(Boolean);
  const ownerPossessiveRe = ownerAliases.length
    ? new RegExp(`(?:${ownerAliases.map(escRe).join("|")})\\s*(?:的\\s*(?:这个|这张|当前|目前|那个)?\\s*(?:任务|工单|目标|工作|事项)|'s\\s+(?:current\\s+)?(?:ticket|task|goal|work))`, "iu")
    : null;
  const withoutTopicLocator = clean.replace(SCOPED_IN_TOPIC_LOCATOR_RE, " ");
  if (!DEICTIC_WORK_RE.test(withoutTopicLocator) && !(ownerPossessiveRe && ownerPossessiveRe.test(withoutTopicLocator))) return false;
  let rest = ownerPossessiveRe ? withoutTopicLocator.replace(new RegExp(ownerPossessiveRe.source, "giu"), " ") : withoutTopicLocator;
  rest = rest.replace(new RegExp(DEICTIC_WORK_RE.source, "giu"), " ");
  rest = stripTransferBoilerplate(rest, [...(opts?.agentAliases ?? []), ...ownerAliases]).replace(/[\s\p{P}\p{S}@]+/gu, "");
  return !/[\p{Script=Han}]|[A-Za-z0-9]{2,}/u.test(rest);
}

export function extractTargetPhraseHits(
  cleanText: string,
  targets: readonly KnownWorkTransferTarget[],
  opts?: { agentAliases?: readonly string[] },
): KnownWorkTransferTarget[] {
  const textWithoutTopicLoc = cleanText.replace(SCOPED_IN_TOPIC_LOCATOR_RE, " ");
  const norm = textWithoutTopicLoc.toLowerCase();
  const deicticQualifiers: Array<{ span: string; core: string }> = [];
  for (const re of [QUALIFIED_DEICTIC_RE, PRE_QUALIFIED_DEICTIC_RE]) {
    for (const m of textWithoutTopicLoc.matchAll(re)) {
      const rawQual = m[1]!;
      if (/(?:话题|会话|对话|私聊|群聊)/u.test(rawQual)) continue;
      const core = normalizeBusinessTitleCore(rawQual, opts?.agentAliases);
      if (core && !deicticQualifiers.some((d) => d.core === core)) deicticQualifiers.push({ span: m[0], core });
    }
  }

  const hasZeroCompetingRemainder = (
    removedSpans: readonly string[],
    allowedTitlePrefix?: string,
  ): boolean => {
    let rem = textWithoutTopicLoc;
    for (const sp of [...removedSpans].sort((a, b) => b.length - a.length)) {
      if (sp) rem = rem.replace(new RegExp(escRe(sp), "giu"), " ");
    }
    if (allowedTitlePrefix) {
      rem = rem.replace(new RegExp(escRe(allowedTitlePrefix), "giu"), " ");
    }
    rem = stripTransferBoilerplate(rem, opts?.agentAliases).replace(/[\s\p{P}\p{S}@]+/gu, "");
    return !/[\p{Script=Han}]|[A-Za-z0-9]{2,}/u.test(rem);
  };

  const includesPhrase = (haystackLower: string, phrase: string): boolean => {
    const pLower = phrase.toLowerCase();
    if (/^[a-z0-9_-]+$/i.test(phrase)) {
      return new RegExp(`(?<![A-Za-z0-9_-])${escRe(pLower)}(?![A-Za-z0-9_-])`, "iu").test(haystackLower);
    }
    return haystackLower.includes(pLower);
  };

  const scored: Array<{ target: KnownWorkTransferTarget; score: number }> = [];
  for (const t of targets) {
    const rawTitle = t.title?.trim() ?? "";
    const coreTitle = rawTitle ? normalizeBusinessTitleCore(rawTitle, opts?.agentAliases) : "";
    const rawSec = t.secondaryText?.trim() ?? "";
    const coreSec = rawSec && rawSec.length <= 24 ? normalizeBusinessTitleCore(rawSec, opts?.agentAliases) : "";
    if (!coreTitle && !coreSec) continue;

    let best = 0;
    if (rawTitle && coreTitle && includesPhrase(norm, rawTitle) && hasZeroCompetingRemainder([rawTitle])) {
      best = Math.max(best, coreTitle.length + 2);
    }
    if (coreTitle && includesPhrase(norm, coreTitle) && hasZeroCompetingRemainder([coreTitle, rawTitle])) {
      best = Math.max(best, coreTitle.length + 1);
    }
    if (!best && coreSec && includesPhrase(norm, coreSec)) {
      const sharedPrefix = coreTitle && coreSec.length >= 2 && coreTitle.includes(coreSec.slice(0, 2))
        ? coreTitle.slice(0, Math.max(0, coreTitle.indexOf(coreSec.slice(0, 2))))
        : undefined;
      if (hasZeroCompetingRemainder([coreSec], sharedPrefix || undefined)) {
        best = Math.max(best, coreSec.length);
      }
    }
    if (!best && coreTitle && deicticQualifiers.length === 1) {
      const q = deicticQualifiers[0]!;
      if (includesPhrase(coreTitle.toLowerCase(), q.core) && hasZeroCompetingRemainder([q.span])) {
        best = Math.max(best, q.core.length);
      }
    }
    if (best > 0) scored.push({ target: t, score: best });
  }
  if (!scored.length) return [];
  const topScore = Math.max(...scored.map((s) => s.score));
  return scored.filter((s) => s.score === topScore || s.score >= Math.max(2, topScore - 1)).map((s) => s.target);
}

export function normalizeWorkTargetKey(targetKey: string, kind: "ticket" | "goal" | "topic"): { strippedId: string; canonicalKey: string } {
  const strippedId = targetKey.trim().replace(/^(?:ticket|goal|topic):/, "");
  return { strippedId, canonicalKey: `${kind}:${strippedId}` };
}

export function directMemberOfTopic(state: Readonly<KuloDurableState>, topicId: string | undefined): string | undefined {
  const tp = topicId && topicId !== "root" ? state.topics?.[topicId] : undefined;
  return tp?.collaboration?.kind === "direct" && tp.collaboration.members.length === 1 ? tp.collaboration.members[0] : undefined;
}

export function resolveAgentActiveConversation(state: Readonly<KuloDurableState> | undefined, agentId: string): { topicId: string; conversationId: number } | undefined {
  if (agentId === "kulo") {
    const root = state?.topics?.root;
    return root && root.deletedAt === undefined && !root.archived ? { topicId: "root", conversationId: root.conversationId } : undefined;
  }
  const agent = state?.workspaceAgents?.[agentId], tp = agent && agent.enabled !== false && agent.topicId ? state?.topics?.[agent.topicId] : undefined;
  return tp && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot ? { topicId: tp.id, conversationId: tp.conversationId } : undefined;
}

export function resolveMemberRecipientTopic(
  stateDoc: Readonly<KuloDurableState>, effectiveOwnerId: string, requestedTopicId?: string, requestedConversationId?: number,
): { recipientTopicId: string; recipientTopic: P.TopicSummary } {
  const deny = (msg: string): never => { throw new KuloHttpError(403, "workspace_scope_denied", msg); };
  const member = stateDoc.workspaceAgents?.[effectiveOwnerId];
  if (!member || member.enabled === false) deny("目标成员不存在或已停用，无法派发跨成员交接。");
  if (requestedTopicId === "root") deny("严禁将工作空间成员的唤醒或信箱消息投递到主会话 root。");
  const recipientTopicId = requestedTopicId ?? member!.topicId, recipientTopic = recipientTopicId ? stateDoc.topics?.[recipientTopicId] : undefined;
  if (!recipientTopic || recipientTopic.deletedAt !== undefined || recipientTopic.archived || recipientTopic.archivedFromRoot) {
    deny("目标成员会话不可用。");
  }
  if (recipientTopicId === "root" || (recipientTopic!.collaboration && !recipientTopic!.collaboration.members.includes(effectiveOwnerId))) {
    deny("目标会话与收件成员归属不匹配，禁止跨会话错投。");
  }
  if (requestedConversationId !== undefined && requestedConversationId !== recipientTopic!.conversationId) {
    deny("传入的 conversationId 与目标成员真实会话不符，禁止错投。");
  }
  return { recipientTopicId: recipientTopicId!, recipientTopic: recipientTopic! };
}

export function isPermanentWakeInvalidationError(err: unknown): boolean {
  return err instanceof KuloHttpError && (err.status === 400 || err.status === 403 || err.status === 404 || err.status === 409);
}

export interface NaturalTurnGoalCandidate {
  id: string;
  topicId: string;
  owner: string;
  status: string;
  assistantDistillation: string;
}

export function resolveNaturalTurnWorkTransferPlan(
  stateDoc: Readonly<KuloDurableState>,
  goalsMap: Readonly<Record<string, NaturalTurnGoalCandidate>>,
  caller: { topicId: string; callerId: string; isWorker: boolean },
  cid: number,
  entries: readonly EntryRecord[],
): { mode: WorkTransferMode; targetAgentId: string; targetKey: string; kind: "ticket" | "goal" | "topic"; topicId: string; grantedByEntryId: number } | undefined {
  if (caller.isWorker || !caller.topicId || !isNaturalForegroundUserTurnEntries(entries)) return undefined;
  const userEntry = [...entries].reverse().find((e) => (KuloUserEntry.is(e) || UserEntry.is(e)) && !isAutomaticScheduleTurnEntry(e));
  if (!userEntry || Number(userEntry.conversationId) !== cid) return undefined;
  const text = extractUserEntryPlainText(userEntry).trim(), mode = text ? classifyExplicitWorkTransferText(text) : null;
  if (!mode) return undefined;

  const namedMembers = Object.values(stateDoc.workspaceAgents ?? {}).filter((a) =>
    Boolean(a && a.id !== "kulo" && a.enabled !== false && new RegExp(`(?:@\\s*(?:${escRe(a.name)}|${escRe(a.id)})(?![A-Za-z0-9_-])|(?:转交给?|移交给?|交由|改由|交给|让|请)\\s*@?\\s*(?:${escRe(a.name)}|${escRe(a.id)})(?![A-Za-z0-9_-]))`, "iu").test(text)));
  if (namedMembers.length > 1) return undefined;
  const targetAgentId = namedMembers.length === 1 ? namedMembers[0]!.id
    : /(?:@\s*kulo(?![A-Za-z0-9_-])|(?:转交给?|移交给?|交由|改由|交给|让|请)\s*@?\s*kulo(?![A-Za-z0-9_-])|\bkulo\b\s*(?:来|全权)?(?:接手|接管|负责))/iu.test(text) ? "kulo"
    : /(?:(?:你|由你)(?:来)?(?:接手|接管|全权负责|负责)|帮我(?:盯|跟进|监督)|\b(?:you\s+own|take\s+over|keep\s+an\s+eye\s+on|supervise)\b)/iu.test(text)
      ? (caller.topicId === "root" ? "kulo" : directMemberOfTopic(stateDoc, caller.topicId)) : undefined;
  if (!targetAgentId) return undefined;

  const matchIds = <T extends { id: string }>(items: readonly T[]): T[] => {
    const hits = items.filter((it) => it.id.length >= 2 && new RegExp(`(?<![A-Za-z0-9_-])${escRe(it.id)}(?![A-Za-z0-9_-])`, "u").test(text));
    return hits.filter((it) => !hits.some((o) => o !== it && o.id.length > it.id.length && o.id.includes(it.id)));
  };
  const openTickets = Object.values(stateDoc.tickets ?? {}).filter((t) => t.status !== "closed");
  const openGoals = Object.values(goalsMap).filter((g) => g && g.status !== "cancelled");
  const openTopics = Object.values(stateDoc.topics ?? {})
    .filter((tp): tp is P.TopicSummary => Boolean(tp && tp.id !== "root" && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot));
  const explicitPrefixed = [...text.matchAll(/\b(ticket|goal|topic):([A-Za-z0-9_.-]+)(?![A-Za-z0-9_.-])/giu)];
  if (explicitPrefixed.length > 1) return undefined;
  const mTickets = matchIds(openTickets), mGoals = !mTickets.length ? matchIds(openGoals) : [];
  const mTopics = !mTickets.length && !mGoals.length ? matchIds(openTopics) : [];
  if (mTickets.length > 1 || mGoals.length > 1 || mTopics.length > 1) return undefined;
  const mTicket = mTickets[0], mGoal = mGoals[0], mTopic = mTopics[0];
  const noCode = text.replace(/```[\s\S]*?```/g, " ").replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/`[^`]*`/g, " ").trim();
  const allAgents = [
    { id: "kulo", aliases: [...new Set(["kulo", stateDoc.workspaceAgents?.kulo?.name ?? "Kulo"].filter(Boolean))] },
    ...Object.values(stateDoc.workspaceAgents ?? {})
      .filter((a): a is NonNullable<typeof a> => Boolean(a && a.id !== "kulo" && a.enabled !== false))
      .map((a) => ({ id: a.id, aliases: [...new Set([a.id, a.name].filter(Boolean))] })),
  ];
  const allAliases = allAgents.flatMap((c) => c.aliases);
  const topicOfTicket = (t: P.TicketRecord) => t.originTopicId ?? (t.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(t.originConversationId)] : undefined) ?? "root";
  let targetSpec: { targetKey: string; kind: "ticket" | "goal" | "topic"; topicId: string } | undefined;
  let explicitScopeTopicId: string | undefined;
  if (explicitPrefixed.length === 1) {
    const pKind = explicitPrefixed[0]![1]!.toLowerCase() as "ticket" | "goal" | "topic";
    const pId = explicitPrefixed[0]![2]!;
    if (pKind === "topic") {
      if (hasGenuineWholeTopicTransferIntent(text, { agentAliases: allAliases, explicitTopicId: pId })) {
        targetSpec = { targetKey: `topic:${pId}`, kind: "topic", topicId: pId };
      } else {
        explicitScopeTopicId = pId;
      }
    } else if (pKind === "goal") {
      const g = goalsMap[pId];
      if (g) targetSpec = { targetKey: `goal:${g.id}`, kind: "goal", topicId: g.topicId };
    } else {
      const t = stateDoc.tickets?.[pId];
      if (t) targetSpec = { targetKey: `ticket:${t.id}`, kind: "ticket", topicId: topicOfTicket(t) };
    }
  } else if (mTicket) targetSpec = { targetKey: `ticket:${mTicket.id}`, kind: "ticket", topicId: topicOfTicket(mTicket) };
  else if (mGoal) targetSpec = { targetKey: `goal:${mGoal.id}`, kind: "goal", topicId: mGoal.topicId };
  else if (mTopic) {
    if (hasGenuineWholeTopicTransferIntent(text, { agentAliases: allAliases, explicitTopicId: mTopic.id })) {
      targetSpec = { targetKey: `topic:${mTopic.id}`, kind: "topic", topicId: mTopic.id };
    } else {
      explicitScopeTopicId = mTopic.id;
    }
  }
  if (!targetSpec && (explicitPrefixed.length === 0 || explicitScopeTopicId !== undefined) && !mTicket && !mGoal) {
    const ownerMentions = allAgents.filter((c) =>
      c.id !== "kulo" && c.id !== targetAgentId
      && c.aliases.some((a) => new RegExp(`(?<![A-Za-z0-9_:-])${escRe(a)}(?![A-Za-z0-9_-])`, "iu").test(noCode)));
    const allWork: KnownWorkTransferTarget[] = [
      ...openTickets.filter((t) => t.status !== "stopped").map((t) => {
        const tid = topicOfTicket(t);
        return { kind: "ticket" as const, id: t.id, topicId: tid, ownerId: t.memberExecution?.memberId ?? directMemberOfTopic(stateDoc, tid), title: t.title, secondaryText: t.goal };
      }),
      ...openGoals.filter((g) => g.status !== "completed").map((g) => ({
        kind: "goal" as const, id: g.id, topicId: g.topicId, ownerId: g.owner, title: g.assistantDistillation,
      })),
    ];
    const scopedPool = explicitScopeTopicId
      ? allWork.filter((w) => w.topicId === explicitScopeTopicId)
      : ownerMentions.length === 1
        ? allWork.filter((w) => w.ownerId === ownerMentions[0]!.id || (stateDoc.workspaceAgents?.[ownerMentions[0]!.id]?.topicId && w.topicId === stateDoc.workspaceAgents?.[ownerMentions[0]!.id]?.topicId))
        : (caller.topicId !== "root" ? allWork.filter((w) => w.topicId === caller.topicId) : allWork);
    const workText = explicitScopeTopicId
      ? noCode.replace(SCOPED_IN_TOPIC_LOCATOR_RE, " ").replace(new RegExp(`(?<![A-Za-z0-9_-])${escRe(explicitScopeTopicId)}(?:\\s*(?:(?:里(?:面|边|头)?|中|内|下(?:面)?|上)\\s*的?|[，,：:]))?(?![A-Za-z0-9_-])`, "giu"), " ")
      : noCode;
    const hasGoalWord = /(?:目标|\bgoal\b)/iu.test(workText) && !/(?:工单|任务|\bticket\b|\btask\b)/iu.test(workText);
    const hasTicketWord = /(?:工单|\bticket\b)/iu.test(workText) && !/(?:目标|\bgoal\b)/iu.test(workText);
    const narrow = (items: readonly KnownWorkTransferTarget[]) =>
      hasGoalWord ? items.filter((w) => w.kind === "goal") : hasTicketWord ? items.filter((w) => w.kind === "ticket") : [...items];
    const rawHits = extractTargetPhraseHits(workText, scopedPool, { agentAliases: allAliases });
    const phraseHits = rawHits.length > 1 ? narrow(rawHits) : rawHits;
    if (phraseHits.length === 1) {
      const hit = phraseHits[0]!;
      targetSpec = { targetKey: `${hit.kind}:${hit.id}`, kind: hit.kind, topicId: hit.topicId };
    } else if (!phraseHits.length && !explicitScopeTopicId && caller.topicId !== "root"
        && hasGenuineWholeTopicTransferIntent(noCode, { agentAliases: allAliases, explicitTopicId: caller.topicId })) {
      targetSpec = { targetKey: `topic:${caller.topicId}`, kind: "topic", topicId: caller.topicId };
    } else if (!phraseHits.length && hasUnconflictedDeicticTransferRef(workText, {
      agentAliases: allAliases,
      namedOwnerAliases: ownerMentions.length === 1 ? ownerMentions[0]!.aliases : undefined,
    })) {
      const cands = narrow(scopedPool);
      if (cands.length === 1) {
        targetSpec = { targetKey: `${cands[0]!.kind}:${cands[0]!.id}`, kind: cands[0]!.kind, topicId: cands[0]!.topicId };
      }
    }
    if (!targetSpec && (mode === "owner" || targetAgentId !== caller.callerId || namedMembers.length > 0 || /@\s*kulo(?![A-Za-z0-9_-])/iu.test(text))) {
      throw new KuloHttpError(409, "unmatched_transfer_target", "用户原话未指定匹配的目标 ID、明确当前任务指代词或正向匹配标题，拒绝盲目移交无关工单。");
    }
  }
  if (!targetSpec) return undefined;
  return { mode, targetAgentId, ...targetSpec, grantedByEntryId: Number(userEntry.id) };
}
