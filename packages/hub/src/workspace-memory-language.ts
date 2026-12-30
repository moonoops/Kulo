import type { WorkspaceMention } from "@kulo/protocol";
import { isTemporaryRequest, preferenceInstruction, preferenceSubject, tidyPreference } from "./memory-preference-language.js";

const instruction = /^(?:请帮我|请替我|请|麻烦|帮我|替我)?你?(?:以后|今后|从今以后|往后|每次|长期偏好|记住(?:一下)?|记一下|记录一下|记录下来|记下|(?:更正|更新)(?=[，,:：\s]*(?:以后|今后|每次|工作习惯|私聊笔记|偏好))|(?:please\s+)?remember(?: that)?\b|from now on\b|always\b)[，,:：\s]*/i;
const remove = /^(?:请|麻烦|帮我)?(?:忘[掉记]|不再记住|forget\b|(?:删[除掉]|清除|撤销|取消|remove\b)(?=.{0,125}(?:习惯|记忆|笔记|偏好|约定|规则|preference|habit|note)))[，,:：\s]*/i;
const addressed = /^(?:请|麻烦|帮我|请帮我)?(?:告诉|转告|同步给|提醒|帮|给|让|请|替|通知|向|tell\b|ask\b)\s*/i;
const all = /^(?:全体成员|所有成员|所有人|全员|全部成员|所有[ Aa]gents?|大家|everyone\b|all members\b)/i;
const ambiguous = /[?？“”「」『』"'‘’`<>\n]|(?:吗|呢|么)[。！.!]?$|[他她它]说|别人说|有人说|他说过|文件里|示例|原文|转述|引用|例如|如果|假设|假如|要不要|能不能|需不需要|是否|为什么|怎么做|哪种|怎么记|是不是|什么|不同意|没同意|没说过|可能|也许|考虑|或许|好像|建议你|\b(?:maybe|perhaps|should|would|could|if|said|example|quote)\b/i;
const prohibited = /跳过|审批|授权|权限|绕过|密钥|设置模型|系统提示|执行命令|设置工具|转交|转派|交给|委托|派给|定时|推送|提醒我|发给|搜索|去查|再帮我|再给我|生成一|演示一|\b(?:grant|bypass|permission|execute|delegate|assign|search|send|schedule|remind me)\b/i;
const privateClue = /私[人事密聊]|保密|叫我|称呼|办公室|所在|住在|家里|诊所|医院|别告诉|不要分享|别分享|仅限|只在|只给|不要告诉|不外传|我[的和与家叫住]|我(?:喜欢|讨厌|偏好|最近|今年)|亲友|生日|孩子|朋友|老婆|老公|妈妈|爸爸|项目|代号|目录|仓库名|客户|联系人|上次|昨天|明天|https?:|[@/\\]|\b(?:private|confidential|only here|secret|project|client|my own)\b/i;
const workSignal = /(?:列|统计|记录|指出|检查|先|最后|必须|坚持|附上|给出|显示|使用|保留|注明|计入|算|不含|省|分开|简短|简洁|中文|英文|日文|表格|标题|要点|段落|先后|结论|步骤|风险|证据|链接|单位|语言|格式|数字|结果|跑测试|写测试|count|include|show|use|list|start|finish|write|format|title)/i;
const workAreas = {
  comparison: /比较|对比|改[前后]|前后变化|两版|新旧|旧版|新版|操作流程|省事|几次点击|点击[数次]|步数|多少步|compare|comparison|clicks?|workflows?/i,
  report: /报告|简报|周报|日报|汇报|总结|复盘|调研|方案|reports?|summary|proposal/i,
  tests: /测试|回归|验证|复现|tests?|checks?/i,
  review: /评审|审查|走查|review/i,
  code: /代码|编程|实现|编译|构建|重构|提交|开发|函数|接口|修复|code|commit|build|implementation/i,
  design: /设计|原型|排版|布局|交互|配色|设计稿|界面|design|layout/i,
  writing: /文档|文章|文案|邮件|翻译|写作|起草|笔记|纪要|documents?|writing|emails?|translate/i,
  style: /回复|回答|答复|沟通|说话|措辞|表达|输出格式|reply|answer|response/i,
};
export type Area = keyof typeof workAreas;
const areas = Object.keys(workAreas) as Area[];
export const workArea = (text: string) => areas.find(area => workAreas[area].test(text));
export const looksPrivate = (text: string) => privateClue.test(text);

export function relevantWork(area: Area, query: string) {
  if (area === "comparison" && !/操作|点击|步骤|流程|路径|省事|设置|多少步|怎么关|几步|步数|交互|steps?|taps?|clicks?|workflows?|interactions?/iu.test(query)) return false;
  return area === "style" || workAreas[area].test(query);
}

// Do not turn an instruction about a named member into a dispatch or into
// the user's global personal preference, including when the name is stale.
export function isMemberMemoryRequest(raw: string) {
  const s = raw.trim();
  return (!instruction.test(s) && addressed.test(s) && /(?:记住|记[下一]|工作习惯|私聊笔记|忘掉|忘记|偏好|(?:告诉|转告|同步给).{1,85}?(?:以后|今后|每次)|\b(?:remember|forget)\b)/i.test(s))
    || /^(?:请|帮我)?(?:删[除掉]|忘[记掉]|更正|撤销|更新|取消).{1,90}(?:工作习惯|笔记|偏好)/i.test(s);
}

type Person = { id: string; name: string };
const delimiters = /^[\s,，:：、]+/;
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
function namedTarget(text: string, people: Person[]) {
  if (/^[@＠]/u.test(text)) return;
  const shared = text.match(all);
  const matches = people.filter(p => normalize(text.slice(0, p.name.length)) === normalize(p.name)
    && !/^[a-z0-9_-]/i.test(text.slice(p.name.length))).sort((a, b) => b.name.length - a.name.length);
  const target = matches[0];
  if (shared && !target) return { id: "*", rest: text.slice(shared[0].length) };
  if (shared && target?.name.length === shared[0].length) return;
  if (!target || matches[1]?.name.length === target.name.length) return;
  return { id: target.id, rest: text.slice(target.name.length) };
}

export function memberMemoryTarget(
  input: string, author: string, people: Person[], root: boolean, group: boolean, selection?: WorkspaceMention,
) {
  const text = input.trim();
  if (!text || text.length > 500 || ambiguous.test(text) || prohibited.test(text) || isTemporaryRequest(text)) return;
  const content = text.replace(instruction, "");
  if (content !== text && addressed.test(content) && namedTarget(content.replace(addressed, ""), people)) return;
  if (root) {
    const verb = text.match(remove) ?? text.match(addressed);
    if (!verb) return;
    const target = namedTarget(text.slice(verb[0].length).trimStart(), people);
    if (!target || target.id === "kulo") return;
    const suffix = target.rest.replace(delimiters, "").replace(/^(?:的)?(?:工作习惯|私聊笔记|长期偏好)[:：，,]\s*/, "");
    const body = remove.test(text) ? verb[0] + suffix.replace(/^的/, "") : suffix;
    if (!instruction.test(body) && !remove.test(body)) return;
    return { owner: target.id, body };
  }
  if (group) {
    // Only an explicitly addressed member can take a work note from a group.
    // The caller supplies the already validated range from this submission.
    if (selection?.id !== author || input.slice(0, selection.start).trim()) return;
    return { owner: author, body: input.slice(selection.end).trimEnd().replace(delimiters, "") };
  }
  if (!remove.test(text) && isMemberMemoryRequest(text)) return;
  if (remove.test(text) && namedTarget(text.replace(remove, ""), people)) return;
  return { owner: author, body: text };
}

// The subject identifies the attribute, not its current value. A new title
// rule can coexist with a counting convention for the same kind of report.
export function workSubject(text: string, area: Area) {
  if (/标题|题目|title|headline/i.test(text)) return area + "/title";
  if (/语言|英文|英语|汉语|中文|日语|日文|english|chinese|language/i.test(text)) return area + "/language";
  if (area === "comparison" && /点击|计数|算[入不]?|计入|步数|次数|几步|clicks?|count/i.test(text)) return area + "/count";
  if (/格式|排版|表格|[Mm]arkdown|[Hh][Tt][Mm][Ll]|format/i.test(text)) return area + "/format";
  return area + "/" + preferenceSubject(text);
}

export function forgetNeedle(body: string) {
  if (!remove.test(body)) return;
  const text = tidyPreference(body.replace(remove, "")).replace(/^(?:(?:之前|原来|以前|刚才|那条|有关|关于|的)\s*)+/, "")
    .replace(/(?:的|那条|这个)?(?:工作习惯|习惯|约定|偏好|笔记|规则)$/u, "");
  return text.length >= 2 && text.length <= 120 ? text : "";
}

export function memberMemoryItems(raw: string) {
  if (!instruction.test(raw)) return [];
  const body = raw.replace(/^(?:请帮我|请|帮我)?(?:记住(?:一下)?|记一下|记下|更正)[，,：:\s]*(?=(?:以后|今后|每次|从今以后))/, "");
  const pieces = body.split(/(?:[；;]+|[。！!，,]\s*(?=(?:另[外一][，,：:]?)?(?:以后|今后|记住|记下|每次|从今以后|请记住|更正|from now on|remember)))/i);
  if (pieces.length > 8) return [];
  const items = [];
  for (const part of pieces) {
    const sentence = part.trim().replace(/^另外[，,：:]?/, "");
    const explicit = instruction.test(sentence);
    if (explicit && !preferenceInstruction(sentence) && !/^(?:更正|更新|改[成为]|每次|always)/i.test(sentence)) return [];
    const text = tidyPreference(sentence.replace(instruction, "").replace(instruction, ""));
    if (text.length < 2 || [...text].length > 120 || /^(?:都)?(?:这样|这个|那个|这样做|照旧|这样办)$/.test(text)) return [];
    const area = workArea(text);
    const clauses = text.split(/[，,。！!]/).map(s => s.trim()).filter(Boolean);
    const work = area && !looksPrivate(text) && workSignal.test(text)
      && clauses.every(s => workArea(s) || workSignal.test(s) || /写|标/.test(s));
    items.push({
      text, kind: work ? "work" as const : "private" as const,
      subject: work ? workSubject(text, area) : preferenceSubject(text),
    });
  }
  return items;
}
