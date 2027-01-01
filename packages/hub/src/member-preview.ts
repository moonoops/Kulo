import { unquotedText } from "./agent-routing.js";
import { requestsChatAttachment } from "./attachment-request.js";

// Apply only to the user's own words. A quote, suggested policy or rejected
// proposal is not an instruction about the current task's output.
const discussion = /(?:转述|引用|示例|举例|比如|例如|假如|假设|如果|(?<![仅只])讨论|为什么|什么意思|如何理解|是否应该|要不要|(?:他|她|对方|有人|同事|原文|文档|需求里)(?:曾经|之前)?(?:说|写|要求|建议|提到))|\b(?:example|quote|discuss|they said|what does|what if)\b/iu;
const rejected = /(?:并不|不|并非|并不是|不是|别|不要|无需|不用|不必)(?:要求|说|让)?(?:禁止|不(?:要|许|准|能|用)?|只(?:要|需)?|仅(?:需)?)|\b(?:not|never|don't|do not) (?:just|only|preview only|text only|diff only|do not|forbid)\b/gi;

const noWrite = /(?:不(?:要|准|许|能|得|必|用|允许|需要|可以)?|严禁|禁止|切勿|勿|别|无需)(?:再|去|实际|直接|真的|在任何(?:地方|位置|目录下?))?(?:(?:(?<write>写入?)|新建|创建|生成|修改|改动?|动|保存|输出|产生|更改)(?:或|和|及|、)?){1,3}(?:任何|任意|一个|新的?|临时){0,2}文件/u;
const noDisk = /(?:不要?|禁止|别|无需|严禁)(?:写盘|落盘)|(?:任何|任意|^)文件(?:都|也)?(?:不要?|禁止|别)(?:写入?|创建|生成|修改|改动?|保存|落盘)/u;
const noWriteEn = /\b(?:do not|don't|never|must not|without|avoid) (?:(?:writ(?:e|ing)|creat(?:e|ing)|sav(?:e|ing)|modif(?:y|ying)|edit(?:ing)?|chang(?:e|ing)) (?:or |and )?){1,3}(?:to )?(?:(?:any |a |new |temporary |temp ){0,3}files?|disk)\b|\bno (?:file writes?|files? (?:created|written|changes?)|writes? to disk)\b/i;

const preview = /(?:只(?:要|需(?:要)?)?|仅(?:需(?:要)?)?|先)(?:让我|给我|帮我|要|用)?(?:看(?:一下|看)?|展示|显示|给出|贴出?|提供|返回|发|输出)?(?:完整的?|纯|文字|文本|代码|修改的?|改动的?|预期的?){0,3}(?:预览|差异|补丁|diff\b)/iu;
const chatOnly = /(?:只(?:要|需)?|仅(?:需)?)(?:用|给我|返回|输出|发|给出)?(?:纯)?(?:文字|文本)(?:回复|回答|结果|展示|说明|内容|就行|即可|$)|(?:只|仅)在(?:聊天|对话|消息|回复)(?:框)?(?:中|里)(?:给|贴|回|展示|显示|提供|输出|写|发|说|列)/u;
const previewEn = /\b(?:preview only|(?:text|diff|inline)[ -]only|(?:only|just) (?:(?:show|give|send) me |return |print |provide )?(?:a |the )?(?:text preview|preview|diff|plain text)|(?:reply|respond|show (?:me )?(?:the )?diff) (?:in (?:the )?chat|inline|in plain text) only)\b/i;

const preserveOriginal = /(?:不要?|不(?:准|许|能|得|允许)|禁止|别|勿|无需)(?:直接)?(?:写入?|更改|改动?|动|修改|覆盖|影响|碰|操作|改写)(?:任何|项目里的?|现有的?|原始的?)?(?:原件|原(?:始)?(?:文件|目录|项目|代码)|源(?:文件|码)|项目|代码)|(?:原件|原文件|源文件|原目录|项目|代码)(?:都|也)?(?:(?:不要?|别|禁止)(?:更改|改动?|动|修改|覆盖|写入|变)|只读)|(?:只读|保留)(?:原件|原文件|项目|原目录)|\b(?:leave .{0,24}original.{0,24} (?:untouched|unchanged)|(?:do not|don't) (?:modify|edit|change) (?:the )?originals?)\b/iu;
const editCopy = /(?:在|到|用|对)(?:项目的?)?(?:隔离|临时|暂存)?副本(?:里|中|上)?(?:实际|直接|进行|再)?(?:改|修改|编辑|实现|写|更新)|(?:修改|改动?|编辑)(?:隔离|临时|暂存)?副本|\b(?:edit|modify|change|apply to) (?:a |the )?(?:staged |isolated )?copy\b/iu;
const makeFile = /(?:(?<create>生成|另存|输出|导出|写入|保存)|交付|发给我|提供|给我).{0,16}(?:文件|附件|副本|报告|html|pdf)/iu;
const denyOutput = /(?:不要?|禁止|别|勿|无需|不必|不用)(?:再|去|实际|直接)?(?:生成|交付|输出|发|给|导出|提供|保存|修改|改|在|用|写)|\b(?:do not|don't|without)\b/iu;

// Only a separate, affirmative output instruction can disambiguate an
// exclusion. A reference to a file, a quotation or a suggestion cannot.
const fileInstruction = new RegExp(`^${makeFile.source}$`, "iu");
const textFragment = /^[这那此该本上下](?:[一两几]|\d+)?(?:句(?:话)?|[段行句些](?:内容|文本|文字|注释|批注|备注|说明))$/u;
const readOnly = /(?:只读(?:模式)?|\bread[ -]only(?: mode)?)$/iu;
const quotedRule = /(?:^|[。.!?,;\n])\s*(?:(?:[\p{Script=Han}]{0,4}(?:要求|限制|规则|约束)|(?:hard )?(?:rule|requirement|constraint))\s*:?\s*)?["'“「『]([^"”」』\n]+?)["'”」』](?=\s*(?:$|[。.!?,;\n]))/giu;
const textOnly = (c: string) => preview.test(c) || chatOnly.test(c) || previewEn.test(c);

function requestsFileChange(sentence: string) {
  const main = sentence.split(/\p{Ps}/u, 1)[0]!;
  if (discussion.test(main) || main.includes("?")) return false;
  let edit = false, file = false;
  for (const clause of main.split(",")) {
    const command = clause.trim().replace(/^(?:请(?:帮我)?|帮我|麻烦)?(?:直接)?/u, "");
    if (denyOutput.test(command)) continue;
    const output = fileInstruction.exec(command);
    if (output?.groups?.create) return true;
    file ||= !!output;
    edit ||= /^(?:修改|改动|编辑)/u.test(command);
  }
  return file && edit;
}

function bansWriting(clause: string, outputRequested: boolean) {
  if (noDisk.test(clause) || noWriteEn.test(clause)) return true;
  const match = noWrite.exec(clause);
  if (!match) return false;
  // A definite text fragment is the object being omitted, never the
  // operation itself. Ambiguous subjects and additional prohibitions win.
  const write = match.groups?.write;
  return !outputRequested || !write || !textFragment.test(clause.slice(0, match.index)) ||
    clause.slice(match.index) !== `不${write}文件`;
}

export function memberFileBoundary(text = ""): "preview" | "read_only" | undefined {
  if (!text) return;
  const source = text.normalize("NFKC").replace(/[‘’]/g, "'");
  // Quoted requirements may narrow the boundary, never grant access.
  // Apply the same code, example and blockquote masking to both passes.
  const words = unquotedText(source, []);
  const limits = [];
  for (const [match, quote] of source.matchAll(quotedRule)) {
    if (!quote || discussion.test(match)) continue;
    const rule = quote.replace(rejected, " ").trim();
    if (bansWriting(rule, false) || textOnly(rule) || readOnly.test(rule)) limits.push({ text: quote });
  }
  if (limits.length && unquotedText(source, limits) !== words) return "preview";
  const sentences = words
    .replace(rejected, " ")
    .replace(/([\p{Script=Han}])[ \t]+(?=[\p{Script=Han}]|diff\b)/giu, "$1")
    .split(/[。!;\n]|\.(?=\s|$)|(?<=\?)/u);
  const clauses = sentences.flatMap(c => c.split(/[,\p{Ps}\p{Pe}]/u)).map(c => c.trim()).filter(c => c && !discussion.test(c));
  const outputRequested = sentences.some(requestsFileChange);
  if (clauses.some(c => bansWriting(c, outputRequested) || (readOnly.test(c) && !preserveOriginal.test(c)))) return "preview";
  // "Show only the diff" can refer to the result of edits explicitly
  // requested in a copy. A ban on writing *any* file above still wins.
  const positive = clauses.filter(c => !denyOutput.test(c));
  if (positive.some(c => editCopy.test(c))) return;
  if (clauses.some(textOnly)) return "preview";
  if (clauses.some(c => preserveOriginal.test(c)) && positive.some(c => makeFile.test(c) || requestsChatAttachment(c))) return "read_only";
}

export const isMemberTextPreview = (text?: string) => memberFileBoundary(text) === "preview";
