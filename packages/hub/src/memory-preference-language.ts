export const tidyPreference = (text: string) => text.replace(/\s+/g, " ").trim().replace(/[。.!！]+$/, "");

// A labeled "我的…：…" is the existing information-card syntax. Conversational
// preferences must reach the ordinary chat path, where provenance is checked.
export function isSpokenPreference(name: string, delimiter: string) {
  return !/[:：]/.test(delimiter) && /(?:偏好|喜好|习惯|口味|口感|甜度|称呼|文风|回复语言|默认语言)$/.test(name);
}

const instruction = /^(?:请帮我|请替我|请|麻烦|帮我|替我)?你?(?:记住(?:一下)?|记一下|记录一下|记录下来|记下|记得|以后|今后|从今以后|往后|长期偏好|(?:please\s+)?remember(?: that)?\b|from now on\b)[，,:：\s]*/i;
const exception = /[，,。；;]\s*(?:(?:但(?:是)?|不过|只是|只有|仅限)\s*)?(?:这一次|这次|这回|本次|今天|今日|明天|今晚|仅此|这份|临时|this time\b|today\b)/i;
const temporary = /这一次|这次|这回|本次|仅此|这份|临时|今天|今日|明天|后天|今晚|明早|待会|稍后|下周|下星期|下个月|\b(?:this time|today|tomorrow|tonight)\b/i;
const date = /(?:星期|周|礼拜)[一二三四五六日天末]|\d{1,2}月\d{1,2}日/;
const schedule = /工作日|每天|每晚|每月|每周|[一二三四五六七八九十两\d]{1,3}点|\d{1,2}[:：]\d{2}/;
const action = /帮我|给我|替我|提醒|通知|叫醒|安排|开会|开晨会|发送|推送|预订|取|带|买|交|寄|领|去|发给|打电话/;
const question = /[?？]|(?:吗|呢)[。！.!]?$|^你记得.*(?:什么|哪个|哪种|谁|多少)/;

// Check the source as well as the model suggestion. A retain tool can omit a
// date or rewrite a one-off errand as a habit.
export function isTemporaryRequest(input: string) {
  return temporary.test(input)
    || /提醒我|创建任务|定时(?:发|提醒)|每天.{0,6}(?:点|时|:)|\b(?:remind me|remember to|set a reminder)\b/i.test(input)
    || /记得(?:帮我|给我|替我|把)/.test(input)
    || (date.test(input) && /记得/.test(input))
    || ((date.test(input) || schedule.test(input)) && action.test(input));
}

/** Only explicit instructions can become defaults without confirmation. */
export function preferenceInstruction(input: string) {
  const raw = tidyPreference(input);
  if (!instruction.test(raw) || question.test(raw) || /(?:不要|不用|不必|别)记|替我(?:发送|回复)|执行命令|授权|跳过审批/i.test(raw)) return;
  const main = raw.split(exception, 1)[0]!;
  const text = tidyPreference(main.replace(instruction, ""));
  if (!text || isTemporaryRequest(main) || /^(?:这样|那个|这个|它|都这样)$/.test(text)) return;
  return text;
}

/** Keep the subject and attribute stable across a change of value or polarity. */
export function preferenceSubject(text: string) {
  const key = text.toLowerCase().replace(/^(?:我的?|以后|平时|通常|一般|默认|请|\s)+/g, "")
    .replace(/[\s，,。.!！]/g, "")
    .replace(/^(?:不要|不用|不必|不|别|要)再?(?=给我|喜欢|发送|推送|显示|接收|开启|使用|吃|喝)/, "");
  if (/靠窗|靠过道|坐过道|选过道|走道座|windowseat|aisleseat/.test(key)) return "seat";
  if (/简报|周报|日报|briefing|report/.test(key) && /英语|英文|中文|汉语|日文|english|chinese/.test(key)) return "report-language";
  if (/称呼|^叫我|^叫|callme/.test(key)) return "name";
  if (/回复|回答|答复|交流|answer|reply/.test(key) && /中文|英文|英语|汉语|日文|english|chinese/.test(key)) return "reply-language";

  // The ingredient is an independent choice: adding ice and adding sugar
  // need not conflict, nor should the same choice in two different drinks.
  const ingredient = key.match(/^(.{1,32}?)(?:不要|不用|不必|不|要|别|多|少)?(?:加|放)(.{1,8})$/u)
    ?? key.match(/^(.{1,32}?)(?:要|改成|改为)?(?:去|无|零|半|微|少|多|全|标准|正常|[一二三四五六七八九\d]分)(糖|冰|盐|辣)$/u);
  if (ingredient) {
    const subject = ingredient[1]!.replace(/^(?:喜欢|习惯|喝|吃|点)+/, "").split(/偏好|口味|喜好/)[0]!;
    if (subject) return JSON.stringify([subject, "ingredient", ingredient[2]]);
  }
  const marker = key.match(/^(.{1,32}?)(?:改成|改用|改为|优先|选择|采用|使用|喜欢|偏好|喜好|口味|默认|用|为|是|[:：])/u);
  return marker?.[1] ?? key;
}
