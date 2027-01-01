import { workspaceMentionSource, type WorkspaceAuthor, type WorkspaceMention } from "@kulo/protocol";
import { executionHistoryQuestion } from "./execution-history-question.js";
import { ProjectError } from "./projects.js";
import { isMemberMemoryRequest } from "./workspace-memory-language.js";
import { preferenceInstruction } from "./memory-preference-language.js";

type Person = Pick<WorkspaceAuthor, "id" | "name">;
export type { WorkspaceMention };
export type WorkspaceReference = { workspaceMentions?: WorkspaceMention[]; expectedWorkspaceRevision?: number };
type Action = "assign" | "exclude";
export type WorkspaceDirective = Person & { action: Action };
type Token = Person & { start: number; end: number; at: boolean };
export const greetingOnly = (s: string) =>
  /^(?:早(?:安|上好)?|午安|晚上好|你好|您好|嗨|哈[喽啰]|hello|hi|good (?:morning|afternoon|evening))[呀啊哦~～。！!.,，\s]*$/iu.test(s.trim());
export const memberName = (s: string) => s.normalize("NFKC").toLowerCase();
export function needSelection(msg: string): never { throw new ProjectError(409, "workspace_mention_required", msg); }
export function changedSelection(): never {
  throw new ProjectError(409, "workspace_mention_changed", "成员或点名内容已经改变，请核对后重新点名。");
}

// Validate each selected occurrence against the current identity and the
// unmodified wire text. Never derive an ID by looking up a pasted name.
function selections(raw: string, names: Person[], refs: readonly WorkspaceMention[]) {
  if (!Array.isArray(refs) || refs.length > 64) changedSelection();
  const mentions: WorkspaceMention[] = [];
  const tokens: Token[] = [];
  let cursor = 0, normalized = 0;
  for (const ref of refs) {
    const member = ref && names.find(m => m.id === ref.id);
    if (!member || !member.id || member.id === "*" || member.id.startsWith("outside:") ||
        typeof ref.name !== "string" || memberName(ref.name) !== memberName(member.name) ||
        !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end) ||
        ref.start < cursor || ref.end <= ref.start + 1 || ref.end > raw.length) changedSelection();
    const { id, name } = member;
    const label = raw.slice(ref.start, ref.end).normalize("NFKC");
    if (memberName(label) !== "@" + memberName(name) && !(id === "kulo" && memberName(label) === "@kulo")) changedSelection();
    mentions.push({ id, name, start: ref.start, end: ref.end });
    // Assignment parsing works in normalized text. The original offsets
    // above are the only offsets that go back to the conversation.
    const start = normalized + raw.slice(cursor, ref.start).normalize("NFKC").length;
    normalized = start + label.length;
    tokens.push({ id, name, start, end: normalized, at: true });
    cursor = ref.end;
  }
  return { mentions, tokens };
}

// Natural-language delegation ("让 Coder 做") remains separate from addressing.
// Neither a literal @name nor a selected label can become a second, bare name.
function addPlainNames(src: string, names: Person[], tokens: Token[]) {
  const byName = new Map<string, Person[]>();
  const add = (label: string, m: Person) => {
    const key = memberName(label);
    if (!key) return;
    const found = byName.get(key) ?? [];
    if (!found.some(v => v.id === m.id)) found.push(m);
    byName.set(key, found);
  };
  for (const m of names) {
    add(m.name, m);
    if (m.id === "kulo") add("Kulo", m);
  }
  const keys = [...byName.keys()].sort((a, b) => b.length - a.length);
  if (!keys.length) return;
  const pattern = keys.map(key => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const selected = tokens.slice();
  for (const match of src.matchAll(new RegExp(pattern, "giu"))) {
    const start = match.index, end = start + match[0].length;
    const key = memberName(match[0]), prev = src[start - 1] ?? "";
    if (prev === "@" || (/[\w-]/.test(prev) && /^\w/.test(key)) ||
        (/\w$/.test(key) && /[\w-]/.test(src[end] ?? "")) ||
        selected.some(m => start < m.end && end > m.start)) continue;
    const hits = byName.get(key);
    if (!hits?.length) continue;
    if (hits.length !== 1) needSelection("名称对应多位成员，请先核对名称。");
    const { id, name } = hits[0]!;
    tokens.push({ id, name, start, end, at: false });
  }
  tokens.sort((a, b) => a.start - b.start);
}

const targetVerb = /(?:(?:安排|让|转交给?|转给|交(?:给|由)|给|指定|找|叫|委托给?|委派给?|指派给?|派给|换成|改由|改成|由|请|请使?用|让你用)(?:\s*成员)?|\b(?:ask|have|assign(?:\s+to)?|delegate(?:\s+to)?|use|send\s+to|give\s+to))\s*$/iu;
const exclude = /(?:不要|别|不必|不用|不再|不准|不要再|禁止|排除|无需|不能|不许|不要再把|\b(?:never|do not|don't|exclude|avoid)\b)[^,。.!?？;；\n]{0,32}$/iu;
const cancel = /(?:撤销|取消|解除|撤回|删除|移除|作废|清除|不再沿用|\b(?:undo|cancel|revoke|remove|clear)\b)/iu;
const future = /(?:以后|往后|今后|未来|从现在起|从今往后|下次起|每次|一直都|一律|默认|长期|\b(?:always|never|in future|from now on|by default|going forward)\b)/iu;
const once = /(?:这一次|这次|本次|这回|仅这|只这|\b(?:just|only) this time\b)/iu;
const independent = /(?:各自|分别|各)[^。.!?？\n]{0,8}(?:说|聊|讲|答|回复|看法|风险|意见|评价|观点|建议)|\b(?:each|independently)\b.*\b(?:answer|reply|opinion|risk)/iu;
const self = /(?:你(?:就|来)?(?:自己|亲自)(?:做|来|处理|执行|完成|办)|你来(?:做|处理|执行|完成)|不用(?:转派|委托)|(?:别|不要)(?:转派|委托|找别人)|\b(?:do|handle) (?:it |this )?yourself\b)/iu;
const query = /(?:为什么|为啥|怎么会|是不是|能否说明|说说原因|问一下|我想知道|做完了?[吗没]|(?:到哪|进[展度]|做得)(?:了|如何|怎样|怎么样|呢|吗|了没|到哪|$)|(?:任务|工单|委托|工作|进度|执行)(?:的)?状态|查(?:下|看|一下).{0,16}(?:进度|工作记录)|\b(?:why|(?:ticket|task|job|work) status|progress|is .* done|how is .* going)\b)/iu;
const assignments = /^[\s,:]*(?:请|你|来|负责|先|再|按|帮忙|去|please\b)?\s*(?:定|算|列|给|改|标|画|做|写|负责|修|调|重构|实现|整理|评估|设计|检查|处理|完成|测试|执行|根据|按定稿|编写|开发|制作|(?:implement|write|design|test|review|build|check|run|fix|refactor|update|create)\b)/iu;
const discussionOnly = /^(?:@\S+\s*)?(?:我们|咱们|请|帮我)?(?:先|只|仅|暂时)?(?:讨论|聊聊|解释|讲解|说说|谈谈|discuss\b|explain\b)[^,;。!?\n]*(?:[,;。]\s*(?:不(?:用|要)|先别|别|无需|暂不)[^,;。!?\n]*)*[。!?\s]*$/iu;

// "This time" can qualify a separate discussion after a complete assignment.
// Never infer a standing rule from a second choice or an ambiguous proposal.
function beforeDiscussion(src: string, tokens: Token[]) {
  const member = tokens[0];
  if (tokens.length !== 1 || !member) return;
  const prefix = src.slice(0, member.start).trim();
  if (future.exec(prefix)?.index !== 0 || once.test(prefix) || !targetVerb.test(prefix) ||
    /[,。.!?;\n]|不一定|可能|考虑|打算|想过|建议|再说|暂时|仅限|只限/u.test(prefix)) return;
  const rest = src.slice(member.end).replace(/^[\s,。.;]+/u, "");
  const qualifier = once.exec(rest);
  if (!qualifier || qualifier.index !== 0) return;
  const tail = rest.slice(qualifier[0].length).trim();
  if (/分工|约定|规则|保存|记住|记下|是否|同意|算了|生效|决定|[?？]|\b(?:save|remember|rule|assignment)\b/iu.test(tail)
    || cancel.test(tail)) return;
  const [discussion, ...limits] = tail.split(/[,;。]/u).map(s => s.trim()).filter(Boolean);
  if (!discussion || !discussionOnly.test(discussion) ||
    limits.some(s => !/^(?:也)?(?:先|暂时)?(?:别|不要|不用|无需|不)(?:启动|开始|动手|改|写|执行|实现|派工|委托)/u.test(s))) return;
  return src.slice(0, member.end).trim();
}

export const joinsWorkspaceNames = (gap: string) =>
  /^\s*(?:、|,|和|与|以及|跟|还有|及|and)\s*$/iu.test(gap);

function classify(src: string, tokens: Token[]) {
  const meaningful = src.trim();
  const literalQuestion = /(?:吗|么|呢|[?？])\s*[。!]*$/.test(meaningful);
  const memberStatus = tokens.some(t => /^[\s,.:]*(?:现在|目前|当前|的)?状态(?:如何|怎样|怎么样|呢|吗|[。!?]|$)|^[\s,.:]*(?:your\s+)?status\b/iu.test(src.slice(t.end)));
  const asks = query.test(meaningful) || discussionOnly.test(meaningful) || memberStatus || !!executionHistoryQuestion(meaningful) ||
    (literalQuestion && (future.test(src) || cancel.test(src) || /(?:是否|应该|为什么|谁来做)/u.test(src)));
  const disputed = /(?:我不同意|我没同意|这不是我的意思|我并没有要求|是否应该|要不要|\bshould we\b|^(?:what if|suppose)\b)/iu.test(meaningful);
  const reported = disputed || /(?:如果|假如|\b(?:what if|suppose)\b)/iu.test(meaningful);
  const opinions = independent.test(meaningful);
  const temporary = once.test(src);
  const rule = temporary && !asks && !reported && !opinions ? beforeDiscussion(src, tokens) : undefined;
  const changing = !!rule || (!asks && !reported && !temporary && future.test(src));
  const revoking = !asks && !reported && cancel.test(src) && /(?:指定|分工|安排|委托|约定|排除|规则|指派|assignment|rule|exclusion)/iu.test(src);
  const directives: WorkspaceDirective[] = [];
  const roles: Token[] = [];
  let previous: { end: number; action: Action } | undefined;
  for (const t of tokens) {
    if (t.id === "*" || t.id === "kulo") continue;
    const before = src.slice(0, t.start);
    const clause = before.split(/[,。!?？;；\n]/).at(-1)!;
    const after = src.slice(t.end).trimStart();
    const related = previous && joinsWorkspaceNames(before.slice(previous.end));
    const addressed = /^\s*(?:(?:请|麻烦|帮我)\s*)?$/u.test(before);
    const role = assignments.test(after) && (addressed || /[,。:;；]\s*$/u.test(before) || t.at);
    if (role) roles.push(t);
    const negative = exclude.test(clause) || /^(?:不要再?做|不负责|排除在外)/.test(after);
    if (!(targetVerb.test(clause) || (negative && /(?:排除|别用|不用|exclude|avoid)\s*$/iu.test(clause))
      || revoking || related || /^(?:负责|来做|执行)/.test(after) || role)) continue;
    if (asks || reported || opinions) continue;
    const action = negative ? "exclude" : related ? previous!.action : "assign";
    previous = { end: t.end, action };
    if (!directives.some(d => d.id === t.id && d.action === action)) directives.push({ id: t.id, name: t.name, action });
  }
  const missing = [...src.matchAll(/(?:让|安排|指定|委托给?|委派给?|指派给?|转交给|交给)\s*(?:成员\s*)?([a-z][\w.-]*(?:\s+[a-z][\w.-]*){0,2})\s*(?=做|改|写|查|看|处理|负责|帮|去|接着|完成|实现|测试|分析|审查|审阅|接手|[。!?]|$)/giu)]
    .some(m => !tokens.some(t => t.start === m.index + m[0].indexOf(m[1]!)));
  const revokeAll = revoking && /(?:分工|安排|约定|规则|rules?|assignments?)/iu.test(src) && !directives.length;
  const sequential = directives.filter(d => d.action === "assign").length > 1 &&
    /按(?:照)?(?:定稿|前一|上一步|设计稿)|(?:拿到|收到|等到|完成|交付|定稿|确认)[^。!?？\n]{0,12}(?:后|再)|先[^。!?？\n]*(?:再|然后)|接着|依次|接力|按顺序|\b(?:then|afterwards|in order|sequentially|once .* (?:ready|done))\b/iu.test(src);
  // A conditional cannot authorize delegation or a standing rule. On its own
  // it says nothing about whether the speaker wants work in this conversation.
  const voidCommand = disputed || (reported && (literalQuestion || tokens.length > 0));
  return { directives, roles, changing, rule, revoking, revokeAll, opinions, asks, missing, sequential, voidCommand, selfOnly: self.test(src) };
}

export function readWorkspaceRequest(raw: string, names: Person[], refs: readonly WorkspaceMention[] = []) {
  const { mentions, tokens } = selections(raw, names, refs);
  const text = workspaceMentionSource(raw.normalize("NFKC"));
  addPlainNames(text, names, tokens);
  const memoryTarget = isMemberMemoryRequest(text);
  const decision = classify(text, memoryTarget ? [] : tokens);
  const first = tokens[0];
  const body = first?.at && !text.slice(0, first.start).trim()
    ? text.slice(first.end).replace(/^[\s,:]+/, "") : text.trim();
  // A preference or an explicitly private disclosure is handled in the
  // current conversation. Even a self-run would expose it to task records.
  const preference = !!preferenceInstruction(body) ||
    /^(?:请|帮我|麻烦)?(?:忘掉|忘记|请勿记录|不要记住|别记住|记住|记一下|记下|长期偏好|每次|(?:please\s+)?(?:remember(?! to\b)|forget)\b)/iu.test(body);
  const confidential = /(?:是|属[于於])?私事|请勿转述|仅限私聊|不要转述|不外传|别告诉别人|保密[。.!！]?$|\b(?:confidential|keep (?:it|this) private|do not share)\b/iu.test(body)
    && !/(?:帮我|请你|替我|安排|需要你|写一|做一|生成|实现|执行|提醒我|\bplease (?:write|make|create|run)\b)/iu.test(body);
  const memory = memoryTarget || (!decision.directives.length && !decision.revoking && (preference || confidential));
  return { ...decision, mentions, text, tokens, memory, revoking: !memory && decision.revoking,
    voidCommand: decision.voidCommand || (!text.trim() && !!raw.trim()) };
}
export type WorkspaceRequest = ReturnType<typeof readWorkspaceRequest>;
