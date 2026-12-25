/**
 * Pure leaf helpers for combined-relay ordinal coordination, group quantifier cardinality,
 * plural anaphora resolution, and partitive subset detection (`#130`–`#190` Row 6b).
 * Zero runtime imports so `packages/hub` module cycle boundaries remain strictly acyclic.
 */

const COORD_CONJ_SRC = "(?:和|与|及|以及|连同|还有|、|\\band\\b)";
const wrapExact = (inner: string, bareLeftGuard = "", bareRightGuard = ""): string =>
  `(?:「${inner}」|『${inner}』|"${inner}"|'${inner}'|\`${inner}\`|\\*\\*${inner}\\*\\*|__${inner}__|（${inner}）|\\(${inner}\\)|\\[${inner}\\]|【${inner}】|${bareLeftGuard}${inner}${bareRightGuard})`;
const TICKET_PREFIX_SRC = "(?:(?:工单|任务|子任务|单号|事项|委派|tickets?|tasks?|subtasks?)[ \\t#：:]*)?";
const TICKET_ID_EXACT_SRC = wrapExact("\\bT-(?:[A-Z0-9]+-)*\\d+\\b");
const TICKET_REF_SRC = wrapExact(`(?:${TICKET_PREFIX_SRC}${TICKET_ID_EXACT_SRC})`);
const ORD_BARE_LEFT_GUARD = "(?<![`*_「『\"'(（\\[【])";
const ORD_BARE_RIGHT_GUARD = "(?![`*_」』\"')）\\]】])";
const TEST_INFRA_NOUN_SRC =
  "(?:环境|集群|服|服务器|机|库|数据库|账号|用户|数据|包|域名|地址|链接|入口|页面|模块|服务|接口|系统|平台|中心|工具|框架|脚本|桩|网关|渠道)";
const FIRST_ORDER_SYSTEM_HEAD_RE = new RegExp(
  `^[ \\t]*(?:系统|平台|中心|网关|引擎|渠道|服务|模块|活动|流程|页面|功能|接口)(?![ \\t]*(?:测试|单测|验收|复核|回归)(?![ \\t]*${TEST_INFRA_NOUN_SRC}))`,
  "u",
);
const FIRST_ORDER_TEST_ARTIFACT_HEAD_RE = new RegExp(
  `^[ \\t]*(?:测试|单测|验收|复核|回归)[ \\t]*${TEST_INFRA_NOUN_SRC}`,
  "u",
);
const FIRST_ORDER_ACCEPTANCE_ARTIFACT_RE =
  /^[ \t]*(?:测试|单测|验收|复核|回归)[ \t]*(?:数据|结果|报告|记录|指标|结论|材料|证据)/u;
const FIRST_ORDER_ONLY_RE = /^[`*_「『"'(（\[【]*首单[`*_」』"')）\]】]*$/u;
const ANY_ORD_CORE_SRC =
  "(?:第\\s*[1-3一二三]\\s*单|首单|另一单|(?:第\\s*[1-3一二三]|首|另一)\\s*(?:个|项)\\s*(?:任务|工单|子任务|委派|事项)|\\b(?:first|1st|second|2nd|third|3rd|the\\s+other)\\s+(?:task|ticket|subtask|assignment)\\b)";
const ANY_ORD_ITEM_SRC =
  `(?:${wrapExact(ANY_ORD_CORE_SRC, ORD_BARE_LEFT_GUARD, ORD_BARE_RIGHT_GUARD)}|${TICKET_REF_SRC})`;

const DISTRIBUTIVE_PLURAL_PRED_RE =
  /^[^，,。；;\n]{0,10}?(?:(?<!平|人|日|月|年)均(?!匀|值|摊|分|衡|价|线)[ \t]*(?:已|未|不|没|有|无|为|是|被|遭|受|需|须|应|待|存在|出现|通过|失败|报错|完成|交付|驳回|打回|退回|拒绝)|(?<!手|成|首|全|大)都(?!市|会)[ \t]*(?:已|未|不|没|有|无|为|是|被|遭|受|需|须|应|待|存在|出现|通过|失败|报错|完成|交付|驳回|打回|退回|拒绝))/u;

export function isCoordinatedOrdinalWithId(text: string, ordRe: RegExp): boolean {
  const ord = wrapExact(`(?:${ordRe.source})`, ORD_BARE_LEFT_GUARD, ORD_BARE_RIGHT_GUARD);
  const chain = `(?:[ \\t]*${COORD_CONJ_SRC}[ \\t]*${ANY_ORD_ITEM_SRC}){0,3}`;
  const re = new RegExp(
    `(?:(?<ordL>${ord})${chain}[ \\t]*${COORD_CONJ_SRC}[ \\t]*${TICKET_REF_SRC}|${TICKET_REF_SRC}${chain}[ \\t]*${COORD_CONJ_SRC}[ \\t]*(?<ordR>${ord}))`,
    "giu",
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const ordR = m.groups?.ordR?.trim();
    if (ordR && FIRST_ORDER_ONLY_RE.test(ordR)) {
      const after = text.slice(m.index + m[0].length);
      if (FIRST_ORDER_SYSTEM_HEAD_RE.test(after)) continue;
      if (
        FIRST_ORDER_TEST_ARTIFACT_HEAD_RE.test(after)
        && !(FIRST_ORDER_ACCEPTANCE_ARTIFACT_RE.test(after) && DISTRIBUTIVE_PLURAL_PRED_RE.test(after))
      ) {
        continue;
      }
    }
    return true;
  }
  return false;
}

const PARTITIVE_TICKET_SUBSET_RE =
  /(?:(?:其中|仅(?:有)?|只(?:有)?|当中|里面|另有|还有)[ \t]*(?:[1-3一二两双三][ \t]*(?:单|(?:个|项|份)[ \t]*(?:任务|工单|子任务|委派|事项|成果|结果|产出|交付物))|(?:任务|工单|子任务|委派|事项|成果|产出|交付物))|(?<!(?:全部|所有|两|双|三)[ \t]*)部分[ \t]*(?:任务|工单|子任务|委派|事项|成果|产出|交付物)|\b(?:some|part|only[ \t]+(?:one|two|1|2))[ \t]+(?:of[ \t]+(?:the[ \t]+|these[ \t]+)?)?(?:tasks?|tickets?|subtasks?|assignments?|deliverables?|outputs?)\b)/iu;
const WHOLE_GROUP_ANY_LEN_RE =
  /(?:(?:全部|所有|以上(?:全部|所有)|上述(?:全部|所有))\s*(?:任务|工单|子任务|委派|事项)|\ball\s+(?:of\s+(?:the\s+|these\s+)?)?(?:tasks?|tickets?|subtasks?|assignments?)\b)/iu;
const WHOLE_GROUP_TWO_RE =
  /(?:(?<!第)(?:两|双)\s*单|(?<!第)(?:两|双)\s*(?:个|项)\s*(?:任务|工单|子任务|委派|事项)|\bboth\s+(?:of\s+(?:the\s+|these\s+)?)?(?:tasks?|tickets?|subtasks?|assignments?)\b)/iu;
const WHOLE_GROUP_THREE_RE =
  /(?:(?<!第)三\s*单|(?<!第)三\s*(?:个|项)\s*(?:任务|工单|子任务|委派|事项)|\ball\s+(?:3|three)\s+(?:tasks?|tickets?|subtasks?|assignments?)\b)/iu;
const DELIVERABLE_ANAPHORA_TWO_RE =
  /(?<!第)(?:两|双)\s*(?:项|个|份)\s*(?:成果|结果|产出|交付物)|\bboth\s+(?:of\s+(?:the\s+|these\s+)?)?(?:results?|deliverables?|outputs?)\b/iu;
const DELIVERABLE_ANAPHORA_THREE_RE =
  /(?<!第)三\s*(?:项|个|份)\s*(?:成果|结果|产出|交付物)|\ball\s+(?:3|three)\s+(?:results?|deliverables?|outputs?)\b/iu;
const DELIVERABLE_ANAPHORA_ALL_RE =
  /(?:全部|所有|以上(?:全部|所有)?|上述(?:全部|所有)?)\s*(?:成果|结果|产出|交付物)|\ball\s+(?:of\s+(?:the\s+|these\s+)?)?(?:results?|deliverables?|outputs?)\b/iu;
const BARE_PLURAL_TWO_RE = /(?:两者|二者|双方|\bboth\b)/iu;
const BARE_PLURAL_THREE_RE = /三者/u;
const NON_TICKET_PLURAL_NP_RE =
  /(?:两|二|双|三)\s*(?:个|项|份|条|种|处|路|套|组|端|方)?\s*(?:阶段|步骤|环节|接口|模块|服务|文件|用例|断言|环境|节点|分支|目录|页面|按钮|字段|参数|成果|结果|产出|交付物)|(?:两|二|双|三)\s*(?:个|项|份|条|种|处|路|套|组|端|方)(?!\s*(?:任务|工单|子任务|委派|事项))|\b(?:two|2|three|3)\s+(?:results?|deliverables?|outputs?|stages?|steps?|phases?|modules?|files?|cases?)\b/iu;
const UNBOUNDED_ALL_AFFIRM_RE =
  /(?:均已|都已|均通过|都通过)(?:\s*(?:正式)?(?:交付|发布|完成|通过|合入|上线|结清|核验))?|\bboth\s+(?:are|have\s+been|were)\s+(?:delivered|completed?|done|ready|approved|passed|shipped)\b/iu;

/**
 * Returns true when a clause refers to an unspecified proper subset of tickets (e.g. `其中两单已正式交付`, `部分工单已完成`),
 * distinct from case-level phrases like `两单均因部分用例失败而未通过验收`.
 */
export function isPartitiveTicketSubsetClause(clause: string): boolean {
  return PARTITIVE_TICKET_SUBSET_RE.test(clause);
}

/**
 * Resolves clause-level explicit ticket-group quantifiers, cross-ticket deliverable anaphora
 * (`两项成果` / `所有成果` when >=2 tickets were previously named without a single-ticket plural NP),
 * and plural anaphora (`两单` / `三单` / `两者`), excluding single-ticket objects like `所有阶段`.
 */
export function resolveCombinedGroupQuantifierTargets(
  clause: string,
  groupIds: readonly string[],
  mentionedHistory: readonly string[],
  prevClauseText: string,
): Set<string> | undefined {
  if (groupIds.length < 2 || isPartitiveTicketSubsetClause(clause)) return undefined;
  if (WHOLE_GROUP_ANY_LEN_RE.test(clause)) return new Set(groupIds);
  const ticketK = WHOLE_GROUP_TWO_RE.test(clause) ? 2 : WHOLE_GROUP_THREE_RE.test(clause) ? 3 : 0;
  if (ticketK > 0) {
    if (groupIds.length === ticketK) return new Set(groupIds);
    if (groupIds.length > ticketK && mentionedHistory.length >= ticketK) return new Set(mentionedHistory.slice(-ticketK));
    return undefined;
  }
  const delivK = DELIVERABLE_ANAPHORA_TWO_RE.test(clause)
    ? 2
    : DELIVERABLE_ANAPHORA_THREE_RE.test(clause)
      ? 3
      : DELIVERABLE_ANAPHORA_ALL_RE.test(clause)
        ? (mentionedHistory.length >= 2 ? mentionedHistory.length : 0)
        : 0;
  if (delivK >= 2 && mentionedHistory.length >= delivK && !NON_TICKET_PLURAL_NP_RE.test(prevClauseText)) {
    return new Set(mentionedHistory.slice(-delivK));
  }
  const bareK = BARE_PLURAL_TWO_RE.test(clause) ? 2 : BARE_PLURAL_THREE_RE.test(clause) ? 3 : 0;
  if (bareK > 0 && mentionedHistory.length >= bareK && !NON_TICKET_PLURAL_NP_RE.test(prevClauseText)) {
    return new Set(mentionedHistory.slice(-bareK));
  }
  return undefined;
}

/** Cardinality-aware fallback whole-group affirmation (`!anyExplicit` branch), blocking partial ticket subsets (`其中两单`). */
export function matchesFallbackWholeGroupAffirm(text: string, groupLen: number): boolean {
  if (groupLen < 2 || isPartitiveTicketSubsetClause(text)) return false;
  if (WHOLE_GROUP_TWO_RE.test(text) || BARE_PLURAL_TWO_RE.test(text)) return groupLen === 2;
  if (WHOLE_GROUP_THREE_RE.test(text) || BARE_PLURAL_THREE_RE.test(text)) return groupLen === 3;
  return WHOLE_GROUP_ANY_LEN_RE.test(text) || UNBOUNDED_ALL_AFFIRM_RE.test(text);
}
