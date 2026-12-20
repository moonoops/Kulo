import { tokenizeForMemoryFts } from "./builtin-memory-store.js";

// Match concepts in the query, never rewrite the source or store inferred facts.
// Each group contributes at most one vote, regardless of how many variants match.
const equivalences = [
  ["宾馆", "酒店", "旅馆", "住宿", "民宿"],
  ["出差", "差旅", "公务出行"], ["航班", "机票", "飞机"], ["车票", "火车票", "高铁票", "订票"],
  ["单车", "自行车", "脚踏车"], ["钥匙", "锁匙"], ["停放", "停车", "泊车"],
  ["运动场", "体育场", "体育馆", "运动馆"], ["运动鞋", "跑鞋", "球鞋", "训练鞋"],
  ["存放", "寄存", "收纳"], ["柜子", "储物柜", "寄存柜", "号柜"],
  ["搬家", "搬迁", "搬屋", "换住处", "乔迁"], ["运输", "货运", "物流", "货车", "运货"],
  ["快递", "包裹", "寄件"], ["看牙", "口腔科", "牙医", "牙科"], ["医院", "诊所", "门诊"],
  ["预约", "预订", "预定", "订位"], ["改期", "延期", "推迟", "延后"],
  ["会议", "开会", "例会"], ["发布", "上线", "发版"],
  ["到期", "截止", "期限", "最后期限"],
  ["开销", "支出", "消费"],
  ["订金", "定金", "预付款"], ["发票", "开票"], ["退费", "退款"], ["预算", "经费"],
  ["电邮", "邮件", "邮箱"], ["文件夹", "目录"], ["备份", "备份文件", "备份包"],
  ["笔记本电脑", "笔电", "手提电脑"], ["耳麦", "耳机"], ["相片", "照片", "图片"],
  ["外卖", "点餐", "订餐"], ["餐馆", "饭馆", "餐厅"], ["聚会", "聚餐", "聚一聚"],
  ["礼物", "礼品", "赠礼"],
  ["bike", "bicycle"], ["flight", "plane"], ["meeting", "meetup"], ["booking", "reservation"],
  ["folder", "directory"], ["film", "movie"], ["vacation", "holiday"], ["purchase", "buy", "bought"],
  ["lead", "led", "leading"], ["leave", "left"], ["attend", "attended", "attending"],
  ["begin", "began", "begun", "started", "start"], ["spend", "spent", "spending"],
  ["write", "wrote", "written", "writing"], ["take", "took", "taken", "taking"],
];
const filler = /(?:我们?|你们?|之前|以前|上次|上回|那次|当时|前阵子|前几天|后来|现在|最后|最终|平时|平常|通常|到底|还记得|记得|提[过到]|告诉|帮[忙我]|麻烦|请问|一下|有没有|是否|怎么|怎样|哪个|哪[里儿天家个种位]|多少|什么|时候|星期几|几[点号次天个]|谁|[一哪那这][个只支台套辆些副盆张座条批份段件盏次根本首种]|的|了|吗|呢|是|在|叫)/gu;
const englishFiller = new Set((
  "a an and are as at be by can did do for from had have how i in is it last me my of on our remember that the this to " +
  "was we were what when where which who with you your am has does could would should will some any about get got know " +
  "let tell give remind previous previously ago ve re ll much many long before after want wanted please there recently " +
  "just more than during these those most sure currently first going back looking chat conversation mentioned need like " +
  "now again think thinking recommend recommendations suggest suggestions wondering tips help advice into its or but " +
  "if then out up over all planning since been other really something different ask thanks " +
  "might also through discussions interested information recent able check clarify"
).split(" "));
// Attribute names alone must never retrieve somebody else's name, address or price.
const attribute = /名字|名称|颜色|费用|花费|价格|价钱|金额|数量|编号|位置|地点|时间|日期|负责人?|联系人?|喜欢|偏好|品种|习惯|\b(?:name|cost|price|location|color|date|time|number)\b/giu;
const question = /[?？]|(?:还?记得|记不记得|谁|什么|哪[里儿天家个种位]|几[点号次天个]|多少|怎么|何时|查询|查一下|帮我找|回忆)|\b(?:recall|remember|what|when|where|who|which|how)\b/iu;
const context = /我|还?记得|记不记得|之前|以前|上[次回周个月]|初次|第一次|那|当时|前[阵几]|后来|最后|最终|曾经|说[过的]|提[过到]|定[在了的]|约[在了的]|选[了的]|改[成到为]|放[在哪到]|[用叫选订填写穿买](?:的|了)?什么|负责|哪|几[点号]|谁|记录|原话|历史对话|\b(?:my|our|we|did|previous|last|recall|remember|told)\b/iu;
// In follow-ups, aspect and duration can carry the question without a pronoun.
const implicitRecall = /来着[啊呢吗?？。 ]*$|[的过了]是?(?:什么|啥)|(?:每|隔|等了|花了|用了|持续|间隔|需要)多久/u;
const englishPersonal = /\b(?:i|me|mine|us|myself|again|you (?:said|told|suggested|recommended|gave|mentioned))\b/i;
const firstPersonClaim = /\b(?:i|me|my|mine|myself|we|us|our|ours|ourselves)\b|我/iu;
const pastReply = /\b(?:you(?:'d| had| previously)? (?:said|told|suggested|recommended|gave|listed|shared|wrote|mentioned|explained|provided)|your (?:advice|suggestions?|recommendations?|response|reply|answers?))\b|(?:你|助手)(?:之前|上[回次]|当时|曾经|刚才|给我|都){0,3}(?:说|提[到过]|推荐|建议|回复|回答|列出|告诉|写的|给的)/iu;
const naturalQuestionStart = /^(?:what|when|where|who|whom|whose|which|how|why|did|does|do|was|were|is|are|has|have|had|can|could|would|should|tell me|remind me)\b/i;

function hasNamedOrSpecificQuestionSubject(text: string): boolean {
  const trimmed = text.trim();
  if (!/[?？]\s*$/.test(trimmed)) return false;
  for (const m of trimmed.matchAll(/\b[A-Z][a-z]{2,}\b/g)) {
    if ((m.index ?? 0) > 0 && !englishFiller.has(m[0].toLowerCase())) return true;
  }
  const q = historyQuery(trimmed.normalize("NFKC").toLowerCase());
  return Boolean(q && q.groups.length >= 2);
}

export const asksAboutHistory = (text: string) =>
  text.length <= 512
  && ((question.test(text) && (context.test(text) || englishPersonal.test(text) || hasNamedOrSpecificQuestionSubject(text)))
    || implicitRecall.test(text))
  && !/^(?:请|帮我)?(?:记住|记下|记得提醒|不要记|以后|今后|from now on|remember (?:that|to) )/i.test(text);

export interface HistoryQuery {
  groups: string[][];
  expressions: string[];
  reply: boolean;
  userClaim: boolean;
  english: boolean;
  normalized: string;
}

// Expand only whole words. Matching substrings ("art" in "party") poisons
// both relevance scores and the position of the highlighted excerpt.
function forms(word: string) {
  const base = word.replace(/(?:ies|ied)$/, "y").replace(/(?:ing|ed)$/, "")
    .replace(/(sh|ch|x|ss)es$/, "$1").replace(/(?<![siu])s$/, "");
  if (base.length < 3) return [word];
  const stem = base.replace(/e$/, "");
  const variants = [word, base, base + "s", stem + "ed", stem + "ing"];
  if (/(?:ing|ed)$/.test(word)) variants.push(base + "e", base + "es");
  if (/([bdgmnprt])\1$/.test(base)) variants.push(base.slice(0, -1));
  if (/^[^aeiou]*[aeiou][bdgmnprt]$/.test(base)) variants.push(base + base.at(-1) + "ing", base + base.at(-1) + "ed");
  if (/[^aeiou]y$/.test(base)) variants.push(base.slice(0, -1) + "ies", base.slice(0, -1) + "ied");
  if (/(?:sh|ch|x|ss)$/.test(base)) variants.push(base + "es");
  return [...new Set(variants)];
}

export function historyQuery(normalized: string): HistoryQuery | undefined {
  const tokens = new Set(tokenizeForMemoryFts(normalized.replace(attribute, " ").replace(filler, " "), 96)
    .filter(t => t.length >= 2 && !englishFiller.has(t)).slice(0, 32));
  const groups: string[][] = [];
  for (const variants of equivalences) {
    const key = variants.find(v => /^[a-z]/.test(v) ? tokens.has(v) : normalized.includes(v));
    if (!key) continue;
    for (const variant of variants) for (const part of tokenizeForMemoryFts(variant)) tokens.delete(part);
    groups.push([key, ...variants.filter(v => v !== key)]);
  }
  const english = !/\p{Script=Han}/u.test(normalized) && /[a-z]{2}/.test(normalized);
  for (const token of tokens) groups.push(english && /^[a-z]{3,}$/.test(token) ? forms(token) : [token]);
  if (!groups.length) return;
  // The secondary index contains pairs of adjacent CJK characters or whole words.
  const expressions = groups.slice(0, 24).map(group => group.map(term =>
    "(" + tokenizeForMemoryFts(term).map(t => '"' + t + '"').join(" AND ") + ")",
  ).join(" OR "));
  const subject = normalized.split(/\byou (?:please )?remind me\b/i).at(-1)!;
  const reply = pastReply.test(normalized.replace(/(?:跟|对|向|给|告诉|问)(?:你|助手)/gu, " "))
    || /\b(?:did|had|have) you (?:say|tell|suggest|recommend|give|share|mention|list|write|provide|explain)\b/i.test(normalized)
    || (subject !== normalized && /\b(?:our|earlier|prior|previous|last) (?:\w+ )?(?:chat|conversation|discussion|exchange)\b/i.test(normalized)
      && !/\b(?:my|mine|i|myself|we|ours)\b/i.test(subject));
  const userClaim = !reply && firstPersonClaim.test(normalized);
  return { groups: groups.slice(0, 24), expressions, reply, userClaim, english, normalized };
}

export function naturalHistorySearch(raw: string) {
  const len = raw.match(/[\p{L}\d]/gu)?.length ?? 0;
  if (len < 5) return false;
  if (/[?？]$/.test(raw)) return true;
  const trimmed = raw.trim();
  return trimmed.split(/\s+/).length >= 3 && naturalQuestionStart.test(trimmed);
}

// "I left my bike outside. Can you suggest a lock?" is evidence, whereas a
// search for one's own earlier question should not return that question as a fact.
export function isOnlyQuestion(text: string) {
  return /[?？]\s*$/.test(text) && !/[。！!；;\n]|[.]\s+[A-Z\p{L}]/u.test(text);
}
