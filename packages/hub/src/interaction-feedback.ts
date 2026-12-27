// One authority check for built-in and ACP tools. This recognizes a request to
// change preferences. The agent decides what, if anything, the user meant.
export type Feedback = "settings" | "soft" | "stop" | "resume";

const temporary = /(?:这(?:一)?次|这(?:一)?回|本次|仅此|这条消息|今天|今晚|今日|明天|明早|这会儿|先别|暂时|现在别|这两天|这周|这星期|本周|临时|待会儿|\b(?:this time|just once|for now|today|tomorrow|tonight|right now|this week)\b)/iu;
const reported = /如果|假如|假设|翻译|复述|转述|原文|转发|(?:工具|邮件|系统|群聊|网页|文件|消息|通知)(?:内容|结果|输出|说)?[：:]|(?:他|她|别人|有人|朋友|同事|工具|系统|老板)(?:说|要求|让我|叫我)|\b(?:if i|suppose|translate|repeat|quote|forwarded|tool output|email says)\b/iu;
const question = /怎么|如何|什么偏好|哪些偏好|[?？]|吗[。！! ]*$|是否|要不要|\b(?:what are|how do|how can)\b/iu;
const decline = /(?:不要|别|不用|无需|禁止|不必)\s*(?:把.{1,10})?(?:修改|改|更改|更新|动|调整|写入|保存|记下|记住|记一|记录|回滚|设为|设置|关闭|暂停|开启|恢复)|\b(?:do not|don't|never)\s+(?:change|update|modify|edit|write|save|remember|touch)\b/iu;
const contact = /问我|问起|追问|过问|主动问|[少多]问|别再问|来问|打听|打扰|通知|提醒|推送|汇报|进展|进度|发(?:点|些)?消息|主动(?:联系|聊|来|找)|来找我|找我聊|找我说|联系我|\b(?:ask(?:ing)?(?: me| about)|check[ -]?ins?|check(?:ing)? in|follow(?:ing)? up|interrupt(?:ing)?|notify|notifications?|remind(?:ing)?|progress|updates?)\b/iu;
const durable = /以后|今后|往后|从现在起|下次|平时|每次|记住|记下|记着|记一下|记录|别再|不要再|不用再|不再|别老|别总|不要老|不要总|\b(?:from now on|in future|next time|remember|always|no longer|stop|never|anymore|again|less often|more often)\b/iu;
const frequency = /[少多](?:来|给我|主动|一点|些|点|发|提|打扰|问|说|汇报|聊|通知|推送|联系|几|向我)|减少|降低频率|不必每次|不用每次|别总|不要总|不用总|别老|别频繁|别太|不用那么|仅在|只有|只在|经常|有变化|有进展|有进度|\b(?:less|more|fewer|occasionally|only when|not so often)\b/iu;
const settings = /免打扰|静默|勿扰|安静时段|退订|早报|晨报|静音|打扰边界|主动提醒偏好|通知偏好|提醒偏好|上一版|\b(?:quiet hours?|do not disturb|dnd|mute|unsubscribe|proactive[- ]preferences?|notification preferences?|morning brief(?:ing)?s?)\b/iu;
const change = /(?:改为|改成|修改|设置|设为|调整|记住|记录|写入|更新|暂停|开启|打开|关闭|停止|取消|恢复|撤销|回滚|撤回|回退|还原|屏蔽|加入|加上|别再|不要再|不用再|不再|退订|别发|不要发|别主动|不要主动|去掉|删掉)|\b(?:mute|unsubscribe|stop|don't|do not|never|disable|pause|enable|resume|update|change|set|turn (?:on|off)|roll ?back|undo|revert|restore|no more)\b/iu;

function instruction(raw: string): string {
  const text = raw.trim();
  if (!text || text.startsWith('{"type":"kulo.ui.action"') || /^\[KULO_[A-Z0-9_]+\]/.test(text)) return "";
  const clean = text.replace(/```[\s\S]*?(?:```|$)|`[^`]*`|(?:^|\n)\s*>[^\n]*/g, " ")
    .replace(/[“「『‘"][^”」』’"]*[”」』’"]|(?:^|\s)'[^\n']*'(?=\s|$|[.,!?])/g, " TOPIC ")
    .replace(/从(?:今天|明天|现在)(?:开始|起)/g, "以后").trim();
  return reported.test(clean) || question.test(clean) || decline.test(clean) || temporary.test(clean) ? "" : clean;
}

export const isContactFrequency = (line: string) => contact.test(line) && frequency.test(line);

export function interactionFeedback(raw: string): Feedback | undefined {
  const text = instruction(raw);
  if (!text) return;
  if (change.test(text) && settings.test(text) && !frequency.test(text)) return "settings";
  if (contact.test(text)) {
    if (/撤销|撤回|还原|恢复|重新|照常|可以再|可以继续|还是可以|\b(?:resume|undo|restore)\b/iu.test(text)
      && !/回滚|上一版|偏好设置/iu.test(text)) return "resume";
    if (durable.test(text)) {
      if (frequency.test(text)) return "soft";
      if (/(?:别|不要|不再|不用|停止).{0,16}(?:问|追问|找我聊|提起|提醒)|\b(?:stop|never|don't|do not|no longer).{0,16}\b(?:ask|check|follow|bring|remind)/iu.test(text)) return "stop";
      if (/\bagain\b/iu.test(text)) return "resume";
    }
  }
  if (/(?:关闭|开启|打开|暂停|恢复|取消|屏蔽).{0,12}(?:主动提醒|推送|通知)|(?:主动提醒|推送|通知).{0,12}(?:关闭|开启|暂停|恢复|取消|屏蔽)/u.test(text)) return "settings";
}

export function hasExplicitProactivePreferenceIntent(raw: string, action: "write" | "rollback" = "write"): boolean {
  const kind = interactionFeedback(raw);
  return !!kind && (action === "write" || kind === "settings");
}

export function feedbackGuide(raw: string, route: "builtin" | "acp"): string | undefined {
  const kind = interactionFeedback(raw);
  if (!kind || (kind === "settings" && /免打扰|安静时段|quiet hours|dnd/iu.test(raw))) return;
  const tools = route === "acp" ? 'kulo_schedule(action="prefs_read") → kulo_schedule(action="prefs_write")' :
    "tool_search → kulo_proactive_preferences_read → kulo_proactive_preferences_write";
  return /[\p{Script=Han}]/u.test(raw)
    ? `本轮仅按本人明确的长期互动偏好更新，${tools}。先读再写完整偏好，保留无关条目。不要另存通用记忆或改 SOUL。用最近对话明确“这个”指什么，范围不清就问，不扩大成全局静音。用「原话里的具体话题」标记范围。少问仍可酌情联系，别再问才停止，恢复时移除对应限制。把新偏好放在前面。只有保存回执成功才说已记住。`
    : `Only save explicit ongoing contact preferences this turn. ${tools}. Read then write the full document, preserving unrelated lines. Resolve ‘this’ from nearby chat, ask if unclear, never mute everything by inference. Put new guidance first with the exact topic in quotes. Use discretion for reduced contact. Keep SOUL and general memory unchanged. Remove matching restrictions on resume. Claim success only with a save receipt.`;
}
