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

const UNCOUNTED_PARTITIVE_SUBSET_RE =
  /(?<!(?:全部|所有|两|双|三)[ \t]*)部分[ \t]*(?:任务|工单|子任务|委派|事项|成果|产出|交付物)|\b(?:(?:a[ \t]+)?(?:part|portion|subset|fraction)[ \t]+of|parts[ \t]+of|some(?:[ \t]+of)?)[ \t]+(?:(?:the|these|those|both|all|our|their)[ \t]+)?(?:(?:\d+|two|three)[ \t]+)?(?:tasks?|tickets?|subtasks?|assignments?|deliverables?|results?|outputs?)\b/iu;
const SCOPE_LOC_SRC =
  "(?:中(?!期|途|间|心|断|文|层|度|端|央|等|小)|里(?!程)|内(?!容|部|核|存|置|联)|当中|里面|之(?:中|内|间))";
const SCOPE_DENOM_GUARD_SRC = `(?![ \\t]*${SCOPE_LOC_SRC})`;
const PARTITIVE_ADV_SRC = "(?:(?:已|已经|尚|仍|还|共|目前|当前|暂时|现|仅|只)[ \\t]*)*";
const PARTITIVE_TICKET_SUBSET_RE = new RegExp(
  `(?:(?:其中|仅(?:有)?|只(?:有)?|当中|里面|另有|还有|(?:(?<zhDenom>[23二两双三])[ \\t]*)?(?:单|任务|工单|子任务|委派|事项)[ \\t]*${SCOPE_LOC_SRC})[ \\t]*${PARTITIVE_ADV_SRC}(?:(?:有|存在|剩(?:下|余)?|含|仅(?:有)?|只(?:有)?)[ \\t]*)?(?:(?<subCount>[1-3一二两双三])[ \\t]*(?:单|(?:个|项|份)[ \\t]*(?:任务|工单|子任务|委派|事项|成果|结果|产出|交付物))${SCOPE_DENOM_GUARD_SRC}|(?:任务|工单|子任务|委派|事项|成果|产出|交付物))|(?:^|(?<![没无未不非共总])[ \\t])(?:(?:已|已经|尚|仍|还|目前|当前|暂时|现)[ \\t]*)*(?:有|存在|剩(?:下|余)?)[ \\t]*(?<subCount2>[1-3一二两双三])[ \\t]*(?:单|(?:个|项|份)[ \\t]*(?:任务|工单|子任务|委派|事项|成果|结果|产出|交付物))${SCOPE_DENOM_GUARD_SRC}|\\b(?:(?<engOnly>only[ \\t]+)?(?<engNum>one|two|three|1|2|3)[ \\t]+of|(?<engOnly2>only[ \\t]+)(?<engNum2>one|two|1|2))[ \\t]+(?:(?:of[ \\t]+)?(?:(?:the|these|those|(?<engBoth>both)|all)[ \\t]+)?)(?:(?<engDenom>2|3|two|three)[ \\t]+)?(?:tasks?|tickets?|subtasks?|assignments?|deliverables?|results?|outputs?)\\b)`,
  "iu",
);
const STRICT_ONLY_LOCAL_RE = /(?:(?<!不)仅(?:有)?|(?<!不)只(?:有)?|(?<!\bnot[ \t]+)\bonly[ \t]+)/iu;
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
const SINGLE_TICKET_COMPOUND_CONTAINS_RE =
  /(?:包含|包括|含(?:有)?|分为|拆分为|涵盖)[^，,。；;]{1,24}?(?:和|与|及|以及|、)|(?:提交|产出|生成|输出|提供|完成|编写|新增|附上|附带)(?:了)?[ \t]*(?:(?:1|一)[ \t]*(?:项|个|份|篇|套|张)[^，,。；;]{1,16}?(?:和|与|及|以及|、)[ \t]*(?:另)?[ \t]*(?:[1-3一二两双三]|[项个份篇套张])|(?!(?:(?:1|一)[ \t]*(?:项|个|份|篇|套|张)|关于|针对|围绕|涉及))[^，,。；;由]{1,24}?(?:和|与|及|以及|、)[^，,。；;]{1,16})|由[^，,。；;]{1,20}?(?:和|与|及|以及|、)[^，,。；;]{1,10}?(?:组成|构成)|\b(?:includes?|contains?|consists?\s+of)\b[^,;]{1,32}?\band\b/iu;
const TOPIC_PARALLEL_MODIFIER_RE =
  /(?:关于|针对|围绕|涉及)[^，,。；;]{1,20}?(?:和|与|及|以及|、)[^，,。；;]{1,12}?的[ \t]*(?:报告|文档|方案|说明|总结|分析|成果|交付物)/u;
const EXPLICIT_SINGLE_DELIVERABLE_RE =
  /(?<![0-9一二两三四五六七八九十])(?:1|一)[ \t]*(?:项|个|份|篇|套|张)[ \t]*(?:[^，,。；;]{0,16}?的[ \t]*)?(?:成果|结果|产出|交付物|报告|文档|方案|代码|补丁)|\b(?:1|one|a[ \t]+single)[ \t]+(?:result|deliverable|output|report|document)\b/iu;
const APPOSITIVE_ID_CLAUSE_RE =
  /^(?:具体)?(?:分别)?(?:是|为|即|包括|含|指|系)(?![ \t]*(?:已|未|不|没|通过|完成|交付|失败|驳回))/u;
const BOOK_TITLE_RE = /《[^《》\r\n]{1,48}》|〈[^〈〉\r\n]{1,48}〉|`[^`\r\n]{1,48}`/gu;
const QUOTED_SPAN_RE =
  /「([^「」\r\n]{1,48})」|『([^『』\r\n]{1,48})』|“([^”\r\n]{1,48})”|‘([^’\r\n]{1,48})’|"([^"\r\n]{1,48})"|'([^'\r\n]{1,48})'/gu;
const ARTIFACT_NOUN_MOD_SRC = "(?:验收|测试|核验|复核|检查|评估|分析|交付|发布|上线)";
const ARTIFACT_NOUN_HEAD_SRC = "(?:报告|日志|文档|数据|结果|产物|记录|文件|清单|摘要|说明|草稿|初稿|样稿|底稿|草案|提纲|大纲|纪要|快照|附件)";
const ARTIFACT_NOUN_VO_HEAD_SRC = "(?:报告|日志|文档|数据|产物|记录|文件|清单|摘要|说明|草稿|初稿|样稿|底稿|草案|提纲|大纲|纪要|快照|附件)";
const ARTIFACT_GEN_SV_VERB_SRC =
  "(?:生成|输出|产出|导出|写入|保存|提交|上传|备齐|就绪|完备|完毕|完成|出炉|备好|归档|整理(?:好|完毕|完成|就绪)?|准备(?:好|完毕|就绪)?)(?!(?:版|本|件|稿|包|表|库|目录|文件|路径|的))";
const ARTIFACT_GEN_CHAIN_SRC =
  `(?:[ \\t]*(?:并|且|并且|及|以及|同时|随后|后)[ \\t]*(?:均|都|也)?(?:已|已经)?${ARTIFACT_GEN_SV_VERB_SRC})*`;
const ARTIFACT_SV_SUBJ_GUARD_SRC =
  "(?<!(?:已|已经|均已|都已|现已|业已|刚|刚刚)[ \\t]*(?:正式[ \\t]*)?)(?<!(?<!的[ \\t]*)正式[ \\t]*)";
const ARTIFACT_SV_ADV_GAP_SRC =
  "(?:(?![ \\t]*(?:并|并且|且|同时|随后|然后|接着|继而|而后)(?![A-Za-z0-9])|(?:正式)?(?:交付|发布|上线|合入)|验收通过|通过验收|核验通过)[^，,。；;\\r\\n]){0,10}?";
const ARTIFACT_GEN_VO_GAP_SRC =
  `(?:(?!(?:正式)?(?:交付|发布|上线|合入)(?![ \\t]*${ARTIFACT_NOUN_HEAD_SRC})|验收通过|通过验收|核验通过)[^，,。；;]){0,8}?`;
const ARTIFACT_GEN_PHRASE_RE = new RegExp(
  `(?:${ARTIFACT_SV_SUBJ_GUARD_SRC}${ARTIFACT_NOUN_MOD_SRC}?${ARTIFACT_NOUN_HEAD_SRC}${ARTIFACT_SV_ADV_GAP_SRC}(?:均|都)?(?:已|已经)?${ARTIFACT_GEN_SV_VERB_SRC}${ARTIFACT_GEN_CHAIN_SRC}|(?:均|都)?(?:已|已经)(?:生成|输出|产出|导出|写入|保存|提交|上传|备齐|整理(?:好|完毕|完成)?|准备(?:好|完毕)?)(?:了)?${ARTIFACT_GEN_VO_GAP_SRC}${ARTIFACT_NOUN_MOD_SRC}?${ARTIFACT_NOUN_VO_HEAD_SRC}${ARTIFACT_GEN_CHAIN_SRC})`,
  "gu",
);
const UNBOUNDED_ALL_AFFIRM_RE =
  /(?:均已|都已|均通过|都通过)(?:\s*(?:正式)?(?:交付|发布|完成|通过|合入|上线|结清|核验))?|\bboth\s+(?:are|have\s+been|were)\s+(?:delivered|completed?|done|ready|approved|passed|shipped)\b/iu;

function hasExclusiveSingleDeliverable(text: string): boolean {
  const m = EXPLICIT_SINGLE_DELIVERABLE_RE.exec(text);
  if (!m) return false;
  const before = text.slice(0, m.index);
  const after = text.slice(m.index + m[0].length);
  if (/(?:和|与|及|以及|、)[ \t]*(?:另)?[ \t]*$/u.test(before)) return false;
  if (/^[ \t]*(?:和|与|及|以及|、)/u.test(after)) return false;
  return true;
}

function hasSingleTicketCompoundDeliverables(text: string): boolean {
  const masked = text
    .replace(BOOK_TITLE_RE, "单件标题")
    .replace(QUOTED_SPAN_RE, (_full, g1, g2, g3, g4, g5, g6) => {
      const inner = (g1 ?? g2 ?? g3 ?? g4 ?? g5 ?? g6 ?? "") as string;
      return SINGLE_TICKET_COMPOUND_CONTAINS_RE.test(inner) ? inner : "单件标题";
    });
  return SINGLE_TICKET_COMPOUND_CONTAINS_RE.test(masked)
    && !TOPIC_PARALLEL_MODIFIER_RE.test(masked)
    && !hasExclusiveSingleDeliverable(masked);
}

function parseSmallCount(tok?: string): number {
  if (!tok) return 0;
  const low = tok.toLowerCase();
  if (low === "1" || low === "一" || low === "one") return 1;
  if (low === "2" || low === "二" || low === "两" || low === "双" || low === "two" || low === "both") return 2;
  if (low === "3" || low === "三" || low === "three") return 3;
  return 0;
}

/** Strips intermediate artifact-generation phrases (both SVO and OVS word orders) before verdict checks. */
export function stripArtifactGenPhrases(text: string): string {
  return text.replace(ARTIFACT_GEN_PHRASE_RE, " ");
}

/**
 * Returns true when a clause refers to an unspecified proper subset of tickets (e.g. `其中两单已正式交付`,
 * `本批两单中有一单已正式交付`, `部分工单已完成`), distinct from case-level phrases like `两单均因部分用例失败而未通过验收`
 * and whole-group counts matching `groupLen` or denominator (e.g. `Both tasks have been delivered (2 of 2 tasks).`).
 */
export function isPartitiveTicketSubsetClause(clause: string, groupLen?: number): boolean {
  if (UNCOUNTED_PARTITIVE_SUBSET_RE.test(clause)) return true;
  const m = PARTITIVE_TICKET_SUBSET_RE.exec(clause);
  if (!m) return false;
  const prefixCtx = clause.slice(Math.max(0, m.index - 8), m.index + m[0].length);
  const hasStrictOnly = Boolean(m.groups?.engOnly || m.groups?.engOnly2 || STRICT_ONLY_LOCAL_RE.test(prefixCtx));
  const subK = parseSmallCount(m.groups?.subCount ?? m.groups?.subCount2 ?? m.groups?.engNum ?? m.groups?.engNum2);
  const denomK = parseSmallCount(m.groups?.engDenom ?? m.groups?.engBoth ?? m.groups?.zhDenom);
  if (!hasStrictOnly && subK > 0) {
    if (denomK > 0 && subK >= denomK) return false;
    if (groupLen !== undefined && subK === groupLen) return false;
  }
  return true;
}

type QuantifierResolution =
  | { kind: "targets"; targets: Set<string> }
  | { kind: "partitive" }
  | undefined;

function resolveQuantifierOrPartitive(
  clause: string,
  groupIds: readonly string[],
  mentionedHistory: readonly string[],
  lastExplicitHitCount: number,
  activeSingleHasInternalPlural: boolean,
): QuantifierResolution {
  if (groupIds.length < 2) return undefined;
  if (isPartitiveTicketSubsetClause(clause, groupIds.length)) return { kind: "partitive" };
  if (WHOLE_GROUP_ANY_LEN_RE.test(clause)) return { kind: "targets", targets: new Set(groupIds) };
  const focusedOn = (k: number): boolean =>
    mentionedHistory.length === k || lastExplicitHitCount === k;
  const ticketK = WHOLE_GROUP_TWO_RE.test(clause) ? 2 : WHOLE_GROUP_THREE_RE.test(clause) ? 3 : 0;
  if (ticketK > 0) {
    if (groupIds.length === ticketK) return { kind: "targets", targets: new Set(groupIds) };
    if (groupIds.length > ticketK) {
      if (mentionedHistory.length >= ticketK && focusedOn(ticketK)) {
        return { kind: "targets", targets: new Set(mentionedHistory.slice(-ticketK)) };
      }
      return { kind: "partitive" };
    }
    return undefined;
  }
  const delivK = DELIVERABLE_ANAPHORA_TWO_RE.test(clause)
    ? 2
    : DELIVERABLE_ANAPHORA_THREE_RE.test(clause)
      ? 3
      : DELIVERABLE_ANAPHORA_ALL_RE.test(clause)
        ? (mentionedHistory.length >= 2 ? mentionedHistory.length : 0)
        : 0;
  if (delivK >= 2 && !activeSingleHasInternalPlural) {
    if (mentionedHistory.length >= delivK && (groupIds.length === delivK || focusedOn(delivK))) {
      return { kind: "targets", targets: new Set(mentionedHistory.slice(-delivK)) };
    }
    if (groupIds.length > delivK && (mentionedHistory.length > delivK || mentionedHistory.length === 0)) {
      return { kind: "partitive" };
    }
  }
  const bareK = BARE_PLURAL_TWO_RE.test(clause) ? 2 : BARE_PLURAL_THREE_RE.test(clause) ? 3 : 0;
  if (bareK > 0 && !activeSingleHasInternalPlural && mentionedHistory.length >= bareK) {
    if (groupIds.length === bareK || focusedOn(bareK)) {
      return { kind: "targets", targets: new Set(mentionedHistory.slice(-bareK)) };
    }
    if (groupIds.length > bareK && mentionedHistory.length > bareK) return { kind: "partitive" };
  }
  return undefined;
}

export interface AttributedSubClause {
  idx: number;
  text: string;
  sepBefore: string;
}

export interface ClauseAttributionResult {
  anyExplicit: boolean;
  perMember: Map<string, AttributedSubClause[]>;
  partitiveVeto: Set<string>;
  partitivePartial: Set<string>;
}

/**
 * Attributes combined-relay sub-clauses to individual tickets with persistent single-ticket internal-plural
 * tracking (`activeTargetHasInternalPlural`), strict cardinality-focused quantifier resolution, and
 * unlocalized partitive veto/partial locks that lift only on non-contradictory explicit per-ticket verdicts
 * (`#190`–`#206` Row 6b).
 */
export function attributeCombinedSubClauses(params: {
  subClauses: ReadonlyArray<{ text: string; sepBefore: string }>;
  groupIds: readonly string[];
  mentionedIn: (clause: string) => Set<string>;
  classifyClause: (clause: string, explicitHits?: ReadonlySet<string>) => { veto: boolean; affirm: boolean };
}): ClauseAttributionResult {
  const { subClauses, groupIds, mentionedIn, classifyClause } = params;
  const perMember = new Map<string, AttributedSubClause[]>();
  const mentionedHistory: string[] = [];
  const partitiveVeto = new Set<string>(), partitivePartial = new Set<string>();
  const partitiveVetoPools: Array<Set<string>> = [];
  const explicitlyVetoed = new Set<string>();
  let anyExplicit = false, activeTargets: Set<string> | undefined, pendingPartitivePool: Set<string> | undefined;
  let lastExplicitHitCount = 0, activeTargetHasInternalPlural = false;

  const appendTo = (targets: Iterable<string>, idx: number, sc: { text: string; sepBefore: string }) => {
    for (const mid of targets) {
      const list = perMember.get(mid) ?? [];
      list.push({ idx, text: sc.text, sepBefore: sc.sepBefore });
      perMember.set(mid, list);
    }
  };
  const applyPartitive = (text: string, pool: Set<string>) => {
    const { veto, affirm } = classifyClause(text);
    if (veto) {
      partitiveVetoPools.push(new Set(pool));
      for (const mid of pool) partitiveVeto.add(mid);
    } else if (affirm) {
      for (const mid of pool) partitivePartial.add(mid);
    }
  };

  subClauses.forEach((sc, idx) => {
    const rawHits = mentionedIn(sc.text);
    if (rawHits.size) {
      anyExplicit = true;
      activeTargets = rawHits;
      lastExplicitHitCount = rawHits.size;
      pendingPartitivePool = undefined;
      activeTargetHasInternalPlural =
        NON_TICKET_PLURAL_NP_RE.test(sc.text)
        || (rawHits.size === 1 && hasSingleTicketCompoundDeliverables(sc.text));
      const { veto, affirm } = classifyClause(sc.text, rawHits);
      if (!APPOSITIVE_ID_CLAUSE_RE.test(sc.text)) {
        if (veto) {
          for (const mid of rawHits) {
            explicitlyVetoed.add(mid);
            partitiveVeto.delete(mid);
            partitivePartial.delete(mid);
          }
        } else if (affirm) {
          for (const mid of rawHits) partitivePartial.delete(mid);
          if (partitiveVeto.size > 0) {
            const contradictingPools = partitiveVetoPools.filter((vPool) =>
              [...rawHits].some((mid) => vPool.has(mid))
              && ![...vPool].some((other) => !rawHits.has(other) && (partitiveVeto.has(other) || explicitlyVetoed.has(other))),
            );
            if (contradictingPools.length === 0) {
              for (const mid of rawHits) partitiveVeto.delete(mid);
            } else {
              for (const vPool of contradictingPools) for (const mid of vPool) partitiveVeto.add(mid);
            }
          }
        }
      }
      for (const mid of rawHits) {
        const pi = mentionedHistory.indexOf(mid);
        if (pi >= 0) mentionedHistory.splice(pi, 1);
        mentionedHistory.push(mid);
      }
      appendTo(rawHits, idx, sc);
      return;
    }
    const activeSingleInternalPlural = activeTargets?.size === 1 && activeTargetHasInternalPlural;
    const resolved = resolveQuantifierOrPartitive(
      sc.text, groupIds, mentionedHistory, lastExplicitHitCount, activeSingleInternalPlural,
    );
    if (resolved?.kind === "partitive") {
      const pool = activeTargets && activeTargets.size >= 2
        ? new Set(activeTargets)
        : new Set(mentionedHistory.length >= 2 ? mentionedHistory : groupIds);
      applyPartitive(sc.text, pool);
      pendingPartitivePool = pool;
      activeTargets = undefined;
      activeTargetHasInternalPlural = false;
      return;
    }
    if (resolved?.kind === "targets") {
      anyExplicit = true;
      activeTargets = resolved.targets;
      pendingPartitivePool = undefined;
      activeTargetHasInternalPlural = false;
      appendTo(resolved.targets, idx, sc);
      return;
    }
    if (activeTargets?.size) {
      activeTargetHasInternalPlural =
        activeTargetHasInternalPlural
        || NON_TICKET_PLURAL_NP_RE.test(sc.text)
        || (activeTargets.size === 1 && hasSingleTicketCompoundDeliverables(sc.text));
      appendTo(activeTargets, idx, sc);
    } else if (pendingPartitivePool?.size) {
      applyPartitive(sc.text, pendingPartitivePool);
    }
  });
  return { anyExplicit, perMember, partitiveVeto, partitivePartial };
}

/** Cardinality-aware fallback whole-group affirmation (`!anyExplicit` branch), blocking partial ticket subsets (`其中两单`). */
export function matchesFallbackWholeGroupAffirm(text: string, groupLen: number): boolean {
  if (groupLen < 2 || isPartitiveTicketSubsetClause(text, groupLen)) return false;
  if (WHOLE_GROUP_TWO_RE.test(text) || BARE_PLURAL_TWO_RE.test(text)) return groupLen === 2;
  if (WHOLE_GROUP_THREE_RE.test(text) || BARE_PLURAL_THREE_RE.test(text)) return groupLen === 3;
  return WHOLE_GROUP_ANY_LEN_RE.test(text) || UNBOUNDED_ALL_AFFIRM_RE.test(text);
}
