/**
 * Pure single-pass left-to-right metric scanner, parity validator & file-summary sub-span stripper
 * for work verification and delivery settlement (`#110` / `#115` / `#119` Rows 5 & 7).
 */

const ZERO_LITERAL_SRC = "(?<![0-9.A-Za-z_-])(?:0(?:\\.0+)?|0x0+)(?![0-9.A-Za-z_%])";

const PURE_NEGATED_FAILURE_RE = new RegExp(
  [
    "\\b(?:no|without)\\s+(?:any\\s+)?(?:(?:test|build|check|known|blocking)\\s+)?(?:failures?|failed\\s+(?:tests?|cases?|checks?|builds?)|errors?|issues?|problems?|defects?|bugs?)\\b",
    "(?:无|零|没有|没|未发现|未见|不存在|不含)[ \\t]*(?:任何)?[ \\t]*(?:测试|单测|用例|断言|检查|构建|遗留|明显|其他)?[ \\t]*(?:失败|未通过|不通过|报错|错误|异常|告警|问题|缺陷)",
  ].join("|"),
  "giu",
);

const EXIT_CODE_TOKEN_RE =
  /(?:\bexit[ \t]+(?:code|status)|退出(?:码|代码|状态|状态码|值))[ \t]*[:：=]?[ \t]*(?<val>0x[0-9a-f]+|0b[01]+|0o[0-7]+|[+-]?\d+(?:\.\d+)?)(?![0-9.A-Za-z_%])/giu;
const ZERO_EXIT_VAL_RE = /^(?:[+-]?0(?:\.0+)?|0x0+|0b0+|0o0+)$/i;

const RATE_LABEL_SRC =
  "(?<!非|不是|并非|不含)(?:(?:失败|未通过|不通过|错误|报错|异常)(?:率|比|占比|比例)|\\b(?<!non[- ]?|not[ \\t]+)(?:failure|fail|error)[ \\t]+(?:rates?|ratios?)\\b)";
const RATE_LABEL_RE = new RegExp(RATE_LABEL_SRC, "iu");
const PASS_RATE_LABEL_RE =
  /(?<!未|不|非|没|零|不是|并非|不含)(?:通过(?:率|比|占比|比例)|(?:测试|单测|用例|构建|编译|验证|验收)[ \t]*成功(?:率|比|占比|比例)|\b(?<!non[- ]?|un|not[ \t]+)pass(?:ing)?[ \t]+(?:rates?|ratios?)\b|\b(?:test|build|check)[ \t]+success[ \t]+(?:rates?|ratios?)\b)/iu;
const CONTEXT_SUCCESS_RATE_RE =
  /(?<!未|不|非|没|零|不是|并非|不含)成功(?:率|比|占比|比例)|\b(?<!non[- ]?|un|not[ \t]+)success[ \t]+(?:rates?|ratios?)\b/iu;
const COUNT_FIELD_TAIL_SRC = "(?:数|数量|总数|条数|项数|用例数)[ \\t]*[:：=][ \\t]*\\d+(?![ \\t]*%|\\/\\d)";
const TARGET_RATE_QUALIFIER_RE = new RegExp(
  `(?:(?<!(?:未达|不达|未符合|不符合|不符|低于|高于|超出|偏离|违背|未满足|不满足|按|符合|合乎|如|达到|满足|契合)[ \\t]*)(?:目标|预期|期望|要求|标准)(?![ \\t]*(?:不符|不一致|不同|相反|有误|有偏差|有差距|落空|未达|未满足|${COUNT_FIELD_TAIL_SRC}|(?:全部|所有|均|都|全|顺利|正常|完全|已经|已|可|能|将|会|应|基本)[ \\t]*(?:失败|未通过|不通过|成功|通过|完成|交付|生效|就绪)(?!(?:率|比|占比|比例|[:：=]|[ \\t]*(?:(?:时|后|下|前|情况下|条件下)(?:[ \\t]*的)?|的)(?:[ \\t]*(?:最终|最后|末次))?[ \\t]*(?:退出(?:码|代码|状态|状态码|值)?|失败率|未通过率|不通过率|通过率|错误率|成功率|[:：=])))|(?:失败|未通过|不通过|成功|通过|完成|交付|生效|就绪)(?!(?:率|比|占比|比例|[:：=]|[ \\t]*退出(?:码|代码|状态|状态码|值)|[ \\t]*(?:(?:时|后|下|前|情况下|条件下)(?:[ \\t]*的)?|的)(?:[ \\t]*(?:最终|最后|末次))?[ \\t]*(?:退出(?:码|代码|状态|状态码|值)?|失败率|未通过率|不通过率|通过率|错误率|成功率|[:：=])))))|计划(?!${COUNT_FIELD_TAIL_SRC})|阈值|上限|下限|最低|不低于|至少|\\b(?<!(?:below|under|above|exceed(?:s|ed|ing)?|miss(?:es|ed|ing)?|fell[ \\t]+short[ \\t]+of|not[ \\t]+meet(?:ing)?|failed[ \\t]+to[ \\t]+meet|as)[ \\t]+)(?:target|goal|expected|planned|required|threshold|sla|min(?:imum)?)(?![ \\t]+(?:not[ \\t]+met|missed|failed|mismatch|(?:(?:all|everything|tests?|cases?|checks?)[ \\t]+)?to[ \\t]+(?:pass|succeed|fail|complete)(?![ \\t]+(?:with|at|when|under|if)[ \\t]+(?:exit|status|return|rate)|[ \\t]*[:=])|count[ \\t]*[:=][ \\t]*\\d))\\b)`,
  "iu",
);
const ACTUAL_RATE_MARKER_RE = /(?:实际|实测|\bactual(?:ly)?\b|\bmeasured\b)/iu;
const FINAL_OUTCOME_MARKER_RE = /(?:最终|最后|末次|\bfinal(?:ly)?\b)/iu;
const ATTRIBUTIVE_SUBJECT_BRIDGE_RE =
  /的[^，,。；;]{0,16}?(?:测试|单测|用例|模块|服务|接口|任务|构建)/u;
const OTHER_METRIC_RATE_NOUN_RE =
  /(?:[\p{Script=Han}A-Za-z0-9]{1,12}(?:(?<!概|比)率|比率|占比|比例)|[\p{Script=Han}A-Za-z0-9]{0,12}(?:进度|完成度|覆盖度|饱和度|匹配度|重合度)|(?:压缩|信噪|占空|宽高|长宽|纵横|配|能效|性价|产投|投入产出|费效)比)|\b(?:rates?|ratios?|coverage|utilization|percentile|progress|completion)\b/iu;
const COMPARATIVE_SUFFIX_LEAD_RE =
  /^[ \t]*(?:比|对比|较|低于|高于|少于|多于|小于|大于|远低于|略低于|同比|环比|下降|上升|降低|提升|波动)/u;
const isOtherMetricSuffix = (s: string): boolean =>
  OTHER_METRIC_RATE_NOUN_RE.test(s) && !COMPARATIVE_SUFFIX_LEAD_RE.test(s);
const NON_RATE_ZERO_FIELD_RE =
  /(?:预期|期望|实际|实测|失败|未通过|不通过|测试|单测|用例|断言|次数|重试|退出|\b(?:expected|actual|got|received|failed|tests?|cases?|assertions?|retries|exit)\b)/iu;
const ASSERTION_CONTEXT_BREAK_RE =
  /(?:\b(?:tests?|assertions?|cases?)[ \t]+failed\b|(?:测试|单测|用例|断言)[ \t]*(?:失败|未通过|报错))/iu;
const PRE_MARKER_RE =
  /(?:(?:修复|修改|优化|变更|调整|重构|升级|整改|改)前|旧版|原先|原本|\bbefore(?:\s+(?:the\s+)?(?:fix|change|patch|update))?\b)/iu;
const POST_MARKER_RE =
  /(?:(?:修复|修改|优化|变更|调整|重构|升级|整改|改)后|现(?:在|已|为)|当前|\bafter(?:\s+(?:the\s+)?(?:fix|change|patch|update))?\b|\bnow\b)/iu;
const RATE_VALUE_TOKEN_RE =
  /(?<![0-9.A-Za-z_])(?<pct>\d+(?:\.\d+)?)[ \t]*%|(?<zeroWord>归零|降为零|为零(?![ \t]*%)|为[ \t]*0(?![0-9.A-Za-z_]|[ \t]*%))/giu;
const CLAUSE_SPLIT_BEFORE_RE =
  /(?:[，,\r\n|]|\/|->|→|=>|但(?:是)?|不过|然而|却|(?:^|[ \t]+)(?:且|并且|同时|以及|\band\b|\bwhile\b)[ \t]*|\b(?:but|however|yet)\b)/giu;
const POST_PAREN_NOTE_RE = /^[ \t]*[（(\[【]([^()（）\[\]【】]{1,32})[)）\]】]/u;
const HAS_VALUE_IN_NOTE_RE = /[\d%]|归零|降为零|为零|\bzero\b/iu;
const ACTUAL_ROLE_HEAD_RE =
  /^(?:(?:本次|当前|目前|最新|最终|最后|末次|本轮|此次)[ \t]*)?(?:实际|实测)(?:[ \t]*(?:值|结果|数据|状态|指标|情况))?$|^(?:(?:current|this|latest|final)[ \t]+)?(?:actual|measured)(?:[ \t]+(?:value|result|code|rate|status))?$/iu;
const TARGET_ROLE_HEAD_RE =
  /^(?:(?:原定|预设|既定|本次|当前|仅(?:为|属)?|属于|系)[ \t]*)?(?:目标|预期|期望|计划|要求|标准|阈值)(?:[ \t]*(?:值|指标|标准|要求|上限|下限))?$|^(?:(?:original|preset|current|only)[ \t]+)?(?:target|goal|expected|planned|required|threshold|sla)(?:[ \t]+(?:value|rate|code|level|limit))?$/iu;
const roleNoteHead = (inner: string): string | undefined =>
  HAS_VALUE_IN_NOTE_RE.test(inner) ? undefined : (inner.split(/[，,;/|—\-]/)[0]?.trim() || undefined);
const isActualRoleNote = (inner: string): boolean => { const h = roleNoteHead(inner); return Boolean(h && ACTUAL_ROLE_HEAD_RE.test(h)); };
const isTargetRoleNote = (inner: string): boolean => { const h = roleNoteHead(inner); return Boolean(h && TARGET_ROLE_HEAD_RE.test(h)); };
const RETEST_STAGE_MARKER_RE =
  /(?:(?<!(?:未|尚未|暂未|待|还没|还未)[ \t]*)(?:复测|重测|重跑)|(?<!\b(?:not[ \t]+yet|not|pending)[ \t]+)\b(?:retest(?:ed)?|rerun)\b)/iu;
const RATE_CONTINUATION_MARKER_RE =
  /(?:(?<!(?:未|尚未|暂未|待|还没|还未)[ \t]*)(?:复测|重测|重跑)|回归|首轮|次轮|二轮|三轮|新一轮|本轮|第[ \t]*[1-9一二三四五][ \t]*(?:轮|次|批)|初测|本地|线上|生产|灰度|\bCI\b|(?<!\b(?:not[ \t]+yet|not|pending)[ \t]+)\b(?:retest(?:ed)?|rerun)\b|\b(?:round[ \t]*\d+|retry|prod(?:uction)?|staging)\b|(?:^|[ \t：:=，,])(?:但|不过|然而|却|而)?[ \t]*(?:仅(?:有|为|达)?|只(?:有|为)?|不足|不到|低至|降至|跌至|\b(?:only|just|barely|down[ \t]+to)\b))/iu;
const PCT_OUTCOME_FAIL_SUFFIX_RE =
  /^[ \t]*(?:的[ \t]*)?(?:(?:测试|单测|用例|断言|检查|构建)[ \t]*)?(?:失败|未通过|不通过|报错|异常)|^[ \t]*(?:of[ \t]+(?:the[ \t]+)?)?(?:(?:tests?|cases?|assertions?|checks?)[ \t]+)?(?:failed|failing|errored)\b/iu;
const PCT_OUTCOME_PASS_SUFFIX_RE =
  /^[ \t]*(?:的[ \t]*)?(?:(?:测试|单测|用例|断言|检查|验收)[ \t]*)?通过(?!(?:率|比|占比|比例))|^[ \t]*(?:的[ \t]*)?(?:测试|单测|用例|断言|检查|构建)[ \t]*成功(?!(?:率|比|占比|比例))|^[ \t]*(?:of[ \t]+(?:the[ \t]+)?)?(?:(?:tests?|cases?|assertions?|checks?)[ \t]+)?(?:passed|passing|succeeded)\b/iu;
const detectPctOutcomeSuffix = (s: string): "fail" | "pass" | undefined =>
  PCT_OUTCOME_FAIL_SUFFIX_RE.test(s) ? "fail" : PCT_OUTCOME_PASS_SUFFIX_RE.test(s) ? "pass" : undefined;
const OTHER_RANGE_BREAK_SEP_RE =
  /[，,;\r\n|/]|但(?:是)?|不过|然而|却|(?:^|[ \t]+)(?:且|并且|同时|以及)|\b(?:and|but|while|however|yet)\b/iu;
const OTHER_RANGE_BREAK_STAGE_RE =
  /(?:复测|重测|重跑|回归|单测|单元测试|集成测试|接口测试|系统测试|验收|实测|实际|最终|最后|末次|目标|预期|期望|修复前|修复后|改前|改后|本地|CI|\b(?:retest|rerun|actual|measured|target|expected|final|local)\b)/iu;
const isSameOtherMetricRangeGap = (gap: string): boolean =>
  gap.length > 0 && gap.length <= 32 && !OTHER_RANGE_BREAK_SEP_RE.test(gap)
  && !RATE_LABEL_RE.test(gap) && !PASS_RATE_LABEL_RE.test(gap) && !OTHER_METRIC_RATE_NOUN_RE.test(gap) && !OTHER_RANGE_BREAK_STAGE_RE.test(gap);
const LEFT_INT_BEFORE_SLASH_RE = /(?<![0-9./])(\d+)[ \t]*$/;
const RIGHT_INT_AFTER_SLASH_RE = /^[ \t]*(\d+)(?![0-9.])/;
const PREV_SLASH_BEFORE_LEFT_INT_RE = /\/[ \t]*\d+[ \t]*$/;
const COUNT_FIELD_BEFORE_SLASH_RE = /(?:数|数量|总数|条数|项数|用例数)[ \t]*[:：=][ \t]*\d+[ \t]*$/u;
const EXPLICIT_UNIT_COUNT_AFTER_NUM_RE = /^[ \t]*(?:个|条|项|处|次)[ \t]*(?:通过|失败|跳过|测试|单测|用例|断言)/u;
const TRAILING_BARE_PCT_PAREN_RE =
  /^[^，,。；;！？!?\r\n/]{0,16}[（(\[【][ \t]*(?:(?:仅(?:有|为|达)?|只(?:有|为)?|约(?:为)?|为|是|达|不足|不到|\b(?:only|just|about|around)\b)[ \t]*)?\d+(?:\.\d+)?[ \t]*%[)）\]】]/iu;

function isFieldSeparatorSlash(seg: string, slashIdx: number, clauseStart: number, hasInheritedRatePol = false): boolean {
  const before = seg.slice(clauseStart, slashIdx), after = seg.slice(slashIdx + 1);
  if (PREV_SLASH_BEFORE_LEFT_INT_RE.test(before)) return true;
  const leftM = LEFT_INT_BEFORE_SLASH_RE.exec(before), rightM = RIGHT_INT_AFTER_SLASH_RE.exec(after);
  if (!leftM || !rightM || COUNT_FIELD_BEFORE_SLASH_RE.test(before)) return true;
  if (compareExactDecimals(rightM[1]!, "0") <= 0 || compareExactDecimals(leftM[1]!, rightM[1]!) > 0) return true;
  const afterNum = after.slice(rightM[0].length);
  if (
    RATE_LABEL_RE.test(before) || PASS_RATE_LABEL_RE.test(before) || TRAILING_BARE_PCT_PAREN_RE.test(afterNum)
    || (hasInheritedRatePol && (ACTUAL_RATE_MARKER_RE.test(before) || POST_MARKER_RE.test(before) || FINAL_OUTCOME_MARKER_RE.test(before)))
  ) return false;
  return EXPLICIT_UNIT_COUNT_AFTER_NUM_RE.test(afterNum);
}

function findLastClauseSplitEnd(
  seg: string, from: number, to: number, currentClauseStart: number,
  closedParenSpans?: ReadonlyArray<[number, number]>, hasInheritedRatePol = false,
): number {
  let clauseStart = currentClauseStart;
  const slice = seg.slice(from, to);
  CLAUSE_SPLIT_BEFORE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLAUSE_SPLIT_BEFORE_RE.exec(slice)) !== null) {
    const absPos = from + m.index;
    if (closedParenSpans && findEnclosingSpan(closedParenSpans, absPos)) continue;
    if (m[0] === "/" && !isFieldSeparatorSlash(seg, absPos, clauseStart, hasInheritedRatePol)) continue;
    clauseStart = absPos + m[0].length;
  }
  return clauseStart;
}
const CLOSED_PAREN_RE = /[（(\[【]([^()（）\[\]【】]*)[)）\]】]/gu;
const PURE_PAREN_QUALIFIER_RE =
  /^[ \t]*(?:目标|预期|期望|计划|要求|标准|实际|实测|target|goal|expected|planned|required|actual|measured)[ \t]*$/iu;

function stripIndependentClosedParens(text: string): string {
  return text.replace(CLOSED_PAREN_RE, (full, inner: string) =>
    PURE_PAREN_QUALIFIER_RE.test(inner) || isActualRoleNote(inner) || isTargetRoleNote(inner) ? full : " ",
  );
}

function findClosedParenSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  CLOSED_PAREN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLOSED_PAREN_RE.exec(text)) !== null) spans.push([m.index, m.index + m[0].length]);
  return spans;
}

function findEnclosingSpan(spans: ReadonlyArray<[number, number]>, pos: number): [number, number] | undefined {
  for (const span of spans) {
    if (pos > span[0] && pos < span[1]) return span;
  }
  return undefined;
}

const RATE_SCOPE_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ["unit", /(?:单元测试|单测|\bunit[ \t]+tests?\b)/iu],
  ["integration", /(?:集成测试|\bintegration[ \t]+tests?\b)/iu],
  ["regression", /(?:回归测试|\bregression[ \t]+tests?\b)/iu],
  ["e2e", /(?:端到端测试|\be2e[ \t]+tests?\b)/iu],
  ["api", /(?:接口测试|\bapi[ \t]+tests?\b)/iu],
  ["system", /(?:系统测试|\bsystem[ \t]+tests?\b)/iu],
  ["acceptance", /(?:验收测试|\bacceptance[ \t]+tests?\b)/iu],
];

function extractRateScope(text: string): string {
  for (const [scope, re] of RATE_SCOPE_PATTERNS) {
    if (re.test(text)) return scope;
  }
  return "";
}

function lastRegexEnd(re: RegExp, text: string): number {
  const gRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  let last = -1;
  let m: RegExpExecArray | null;
  while ((m = gRe.exec(text)) !== null) last = m.index + m[0].length;
  return last;
}

/**
 * Sentence-level sequential exit-code evaluator (`#162` Row 5):
 * distinguishes historical baseline exit codes (`修复前退出码：1，修复后退出码：0`) from current measured
 * nonzero exit codes (`退出码：0xC0000005`, `退出码：1`) and scrubs benign/resolved exit-code tokens.
 */
function evaluateExitCodes(text: string): { scrubbed: string; hasNonzeroExit: boolean } {
  let hasNonzeroExit = false;
  const parts = text.split(/([。！？!?；;]+)/u);
  const outParts: string[] = [];

  for (let pi = 0; pi < parts.length; pi++) {
    const seg = parts[pi] ?? "";
    if (pi % 2 === 1 || !seg) {
      outParts.push(seg);
      continue;
    }
    const pendingHistoricalScopes = new Set<string>();
    let lastHistoricalScope: string | undefined;
    const closedParenSpans = findClosedParenSpans(seg);
    let outerClauseStart = 0;
    let lastOuterScanPos = 0;
    let activeParenOpen = -1;
    let innerLastPos = 0;
    let innerClauseStart = 0;
    let parenSawInnerRole = false;
    const scrubRanges: Array<[number, number]> = [];
    EXIT_CODE_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EXIT_CODE_TOKEN_RE.exec(seg)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const isZero = ZERO_EXIT_VAL_RE.test(m.groups?.val ?? "");
      const enclosing = findEnclosingSpan(closedParenSpans, start);
      const scanEnd = enclosing ? enclosing[0] : start;
      if (scanEnd > lastOuterScanPos) {
        outerClauseStart = findLastClauseSplitEnd(seg, lastOuterScanPos, scanEnd, outerClauseStart, closedParenSpans);
        lastOuterScanPos = scanEnd;
      }
      const outerBefore = stripIndependentClosedParens(seg.slice(outerClauseStart, scanEnd));
      let roleText: string;
      let scopeText: string;
      if (enclosing) {
        if (enclosing[0] !== activeParenOpen) {
          activeParenOpen = enclosing[0];
          innerLastPos = enclosing[0] + 1;
          innerClauseStart = enclosing[0] + 1;
          parenSawInnerRole = false;
        }
        innerClauseStart = findLastClauseSplitEnd(seg, innerLastPos, start, innerClauseStart);
        const insidePrefix = seg.slice(innerClauseStart, start);
        const insideWithHead = `${insidePrefix}退出码`;
        innerClauseStart = end;
        innerLastPos = end;
        const inHasRole =
          ACTUAL_RATE_MARKER_RE.test(insidePrefix) || TARGET_RATE_QUALIFIER_RE.test(insideWithHead)
          || PRE_MARKER_RE.test(insidePrefix) || POST_MARKER_RE.test(insidePrefix)
          || FINAL_OUTCOME_MARKER_RE.test(insidePrefix) || RETEST_STAGE_MARKER_RE.test(insidePrefix);
        if (inHasRole) parenSawInnerRole = true;
        roleText = inHasRole || parenSawInnerRole ? insideWithHead : outerBefore;
        scopeText = `${outerBefore} ${insidePrefix}`;
      } else {
        roleText = `${outerBefore}退出码`;
        scopeText = outerBefore;
        outerClauseStart = end;
        lastOuterScanPos = end;
      }
      const actualPos = lastRegexEnd(ACTUAL_RATE_MARKER_RE, roleText);
      let targetPos = lastRegexEnd(TARGET_RATE_QUALIFIER_RE, roleText);
      if (
        targetPos >= 0
        && FINAL_OUTCOME_MARKER_RE.test(roleText)
        && ATTRIBUTIVE_SUBJECT_BRIDGE_RE.test(roleText.slice(targetPos))
      ) {
        targetPos = -1;
      }
      const postInner = POST_PAREN_NOTE_RE.exec(seg.slice(end))?.[1];
      const postActual = Boolean(postInner && isActualRoleNote(postInner));
      const postTarget = !postActual && actualPos < 0 && Boolean(postInner && isTargetRoleNote(postInner));
      const isTarget = postActual ? false : (postTarget || (targetPos >= 0 && actualPos <= targetPos));
      const isHistorical = !postActual && !isTarget && actualPos < 0 && PRE_MARKER_RE.test(roleText) && !POST_MARKER_RE.test(roleText);
      const scope = extractRateScope(scopeText);
      if (isTarget) {
        scrubRanges.push([start, end]);
      } else if (isHistorical) {
        if (!isZero) {
          pendingHistoricalScopes.add(scope);
          lastHistoricalScope = scope;
        }
        scrubRanges.push([start, end]);
      } else if (isZero) {
        if (scope === "") {
          pendingHistoricalScopes.delete("");
          if (lastHistoricalScope !== undefined) pendingHistoricalScopes.delete(lastHistoricalScope);
        } else {
          pendingHistoricalScopes.delete(scope);
          pendingHistoricalScopes.delete("");
        }
        scrubRanges.push([start, end]);
      } else {
        hasNonzeroExit = true;
      }
    }
    if (pendingHistoricalScopes.size > 0) hasNonzeroExit = true;
    if (!scrubRanges.length) {
      outParts.push(seg);
    } else {
      let rebuilt = "";
      let cur = 0;
      for (const [s, e] of scrubRanges) {
        if (s < cur) continue;
        rebuilt += seg.slice(cur, s) + " zero_err_ok ";
        cur = e;
      }
      rebuilt += seg.slice(cur);
      outParts.push(rebuilt);
    }
  }
  return { scrubbed: outParts.join(""), hasNonzeroExit };
}

/**
 * Single-pass sentence-level linear rate classifier (`#158` / `#162` Row 7a & 7b).
 * Enforces temporal + test-scope-matched historical cancellation, unclosed-paren local role scoping,
 * and strict isolation of non-rate assertion comparisons (`预期为 0，实际为 0`).
 */
function evaluateFailureRates(text: string): { scrubbed: string; hasPositiveFailureRate: boolean } {
  let hasPositiveFailureRate = false;
  const parts = text.split(/([。！？!?；;]+)/u);
  const outParts: string[] = [];

  for (let pi = 0; pi < parts.length; pi++) {
    const seg = parts[pi] ?? "";
    if (pi % 2 === 1 || !seg) {
      outParts.push(seg);
      continue;
    }
    let lastPolarity: "fail" | "pass" | undefined;
    const pendingHistoricalScopes = new Set<string>();
    let lastHistoricalScope: string | undefined;
    const closedParenSpans = findClosedParenSpans(seg);
    let outerClauseStart = 0;
    let lastOuterScanPos = 0;
    let outerOtherEnd = -1;
    let activeParenOpen = -1;
    let innerLastPos = 0;
    let innerClauseStart = 0;
    let innerLastPolarity: "fail" | "pass" | undefined;
    let innerOtherEnd = -1;
    let parenHasOwnMetricLabel = false;
    let parenSawInnerRole = false;
    const scrubRanges: Array<[number, number]> = [];

    RATE_VALUE_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RATE_VALUE_TOKEN_RE.exec(seg)) !== null) {
      const valStart = m.index;
      const valEnd = valStart + m[0].length;
      const pctStr = m.groups?.pct;
      const isZeroWord = Boolean(m.groups?.zeroWord);
      const enclosing = findEnclosingSpan(closedParenSpans, valStart);
      const scanEnd = enclosing ? enclosing[0] : valStart;
      if (scanEnd > lastOuterScanPos) {
        if (ASSERTION_CONTEXT_BREAK_RE.test(seg.slice(lastOuterScanPos, scanEnd))) lastPolarity = undefined;
        outerClauseStart = findLastClauseSplitEnd(
          seg, lastOuterScanPos, scanEnd, outerClauseStart, closedParenSpans, lastPolarity !== undefined,
        );
        lastOuterScanPos = scanEnd;
      }

      if (enclosing) {
        if (enclosing[0] !== activeParenOpen) {
          activeParenOpen = enclosing[0];
          innerLastPos = enclosing[0] + 1;
          innerClauseStart = enclosing[0] + 1;
          innerLastPolarity = undefined;
          innerOtherEnd = -1;
          parenHasOwnMetricLabel = false;
          parenSawInnerRole = false;
        }
        if (ASSERTION_CONTEXT_BREAK_RE.test(seg.slice(innerLastPos, valStart))) innerLastPolarity = undefined;
        innerClauseStart = findLastClauseSplitEnd(
          seg, innerLastPos, valStart, innerClauseStart, undefined,
          innerLastPolarity !== undefined || lastPolarity !== undefined,
        );
      }

      const clauseStart = enclosing ? innerClauseStart : outerClauseStart;
      const rawOuterToVal = seg.slice(outerClauseStart, scanEnd);
      const outerBefore = stripIndependentClosedParens(rawOuterToVal);
      const localPrefix = enclosing ? seg.slice(innerClauseStart, valStart) : rawOuterToVal;
      const tailSlice = seg.slice(valEnd, enclosing ? Math.min(enclosing[1] - 1, valEnd + 24) : valEnd + 24);
      const tailStop = tailSlice.search(/[，,\r\n。！？!?；;()（）/|]|(?:^|[ \t]+)(?:且|并|并且|同时|以及|但(?:是)?|\band\b|\bwhile\b|\bbut\b)/iu);
      const rawLocalSuffix = tailStop >= 0 ? tailSlice.slice(0, tailStop) : tailSlice;
      const nextNumIdx = rawLocalSuffix.search(/\d/);
      const beforeNextNum = nextNumIdx >= 0 ? rawLocalSuffix.slice(0, nextNumIdx) : rawLocalSuffix;
      const localSuffix = nextNumIdx >= 0 && /(?:[:：=]|为|是)[ \t]*$/u.test(beforeNextNum) ? "" : beforeNextNum;
      if (enclosing) {
        innerClauseStart = valEnd;
        innerLastPos = valEnd;
      } else {
        outerClauseStart = valEnd;
        lastOuterScanPos = valEnd;
      }

      const detectLabel = (s: string, allowGenericSuccess: boolean): "fail" | "pass" | undefined => {
        if (RATE_LABEL_RE.test(s)) return "fail";
        if (PASS_RATE_LABEL_RE.test(s)) return "pass";
        if (allowGenericSuccess && CONTEXT_SUCCESS_RATE_RE.test(s)) return "pass";
        return undefined;
      };
      const activePrevPol = enclosing ? (innerLastPolarity ?? lastPolarity) : lastPolarity;
      const allowGenSuccess =
        activePrevPol !== undefined || PRE_MARKER_RE.test(localPrefix) || POST_MARKER_RE.test(localPrefix)
        || PRE_MARKER_RE.test(outerBefore) || POST_MARKER_RE.test(outerBefore);
      const outerPol = detectLabel(outerBefore, allowGenSuccess);
      const insidePol = enclosing ? detectLabel(localPrefix, allowGenSuccess) : undefined;
      const ownSuffixLabelPol = !isZeroWord ? detectLabel(localSuffix, false) : undefined;
      const ownSuffixPol = ownSuffixLabelPol ?? (!isZeroWord ? detectPctOutcomeSuffix(localSuffix) : undefined);
      let explicitPolarity: "fail" | "pass" | undefined;
      let suffixPol: "fail" | "pass" | undefined;
      let fallbackRawPol: "fail" | "pass" | undefined;
      const isPureOtherRangeCont = enclosing
        ? innerOtherEnd >= 0 && isSameOtherMetricRangeGap(seg.slice(innerOtherEnd, valStart))
        : outerOtherEnd >= 0 && isSameOtherMetricRangeGap(seg.slice(outerOtherEnd, valStart));
      if (enclosing) {
        const ownInnerPol = insidePol ?? ownSuffixPol;
        const insideHasOwnOtherMetric =
          ownInnerPol === undefined
          && (OTHER_METRIC_RATE_NOUN_RE.test(localPrefix) || (!isZeroWord && isOtherMetricSuffix(localSuffix)));
        if (insideHasOwnOtherMetric || (ownInnerPol === undefined && isPureOtherRangeCont)) {
          innerOtherEnd = valEnd;
          innerLastPolarity = undefined;
          continue;
        }
        innerOtherEnd = -1;
        if (insidePol !== undefined || ownSuffixLabelPol !== undefined || (ownInnerPol !== undefined && ownInnerPol !== outerPol)) {
          parenHasOwnMetricLabel = true;
        }
        explicitPolarity = ownInnerPol ?? (!parenHasOwnMetricLabel ? outerPol : undefined);
        suffixPol = insidePol === undefined ? ownSuffixPol : undefined;
      } else {
        fallbackRawPol = outerPol === undefined ? detectLabel(rawOuterToVal, allowGenSuccess) : undefined;
        const prefixPol = outerPol ?? fallbackRawPol;
        suffixPol = prefixPol === undefined ? ownSuffixPol : undefined;
        explicitPolarity = prefixPol ?? suffixPol;
        if (explicitPolarity === undefined && isPureOtherRangeCont) {
          outerOtherEnd = valEnd;
          lastPolarity = undefined;
          continue;
        }
        outerOtherEnd = -1;
      }

      let polarity: "fail" | "pass" | undefined = explicitPolarity;
      if (!polarity) {
        const prefixForOther = enclosing
          ? (parenHasOwnMetricLabel ? localPrefix : `${outerBefore} ${localPrefix}`)
          : outerBefore;
        if (OTHER_METRIC_RATE_NOUN_RE.test(prefixForOther) || isOtherMetricSuffix(localSuffix)) {
          if (enclosing) {
            innerOtherEnd = valEnd;
            innerLastPolarity = undefined;
          } else {
            outerOtherEnd = valEnd;
            lastPolarity = undefined;
          }
          continue;
        }
        const canInherit = !isZeroWord
          ? (POST_MARKER_RE.test(prefixForOther) || ACTUAL_RATE_MARKER_RE.test(prefixForOther)
            || TARGET_RATE_QUALIFIER_RE.test(prefixForOther) || FINAL_OUTCOME_MARKER_RE.test(prefixForOther)
            || RATE_CONTINUATION_MARKER_RE.test(prefixForOther))
          : (POST_MARKER_RE.test(prefixForOther) && !NON_RATE_ZERO_FIELD_RE.test(prefixForOther));
        if (canInherit) polarity = enclosing ? (innerLastPolarity ?? outerPol ?? lastPolarity) : lastPolarity;
      }
      if (!polarity) continue;
      if (explicitPolarity) {
        if (enclosing) innerLastPolarity = explicitPolarity;
        else lastPolarity = explicitPolarity;
      }

      let roleText: string;
      if (enclosing) {
        const inHasRole =
          ACTUAL_RATE_MARKER_RE.test(localPrefix) || TARGET_RATE_QUALIFIER_RE.test(localPrefix)
          || PRE_MARKER_RE.test(localPrefix) || POST_MARKER_RE.test(localPrefix)
          || FINAL_OUTCOME_MARKER_RE.test(localPrefix) || RETEST_STAGE_MARKER_RE.test(localPrefix);
        if (inHasRole) parenSawInnerRole = true;
        roleText = inHasRole || parenSawInnerRole ? localPrefix : outerBefore;
      } else {
        roleText = outerPol === undefined && fallbackRawPol !== undefined ? rawOuterToVal : outerBefore;
      }
      const cmpOp = /(>=|≥|>|不低于|至少)[ \t]*$/u.exec(localPrefix)?.[1];
      const actualPos = Math.max(
        lastRegexEnd(ACTUAL_RATE_MARKER_RE, roleText),
        lastRegexEnd(RETEST_STAGE_MARKER_RE, roleText),
      );
      let targetPos = lastRegexEnd(TARGET_RATE_QUALIFIER_RE, roleText);
      if (
        targetPos >= 0
        && FINAL_OUTCOME_MARKER_RE.test(roleText)
        && ATTRIBUTIVE_SUBJECT_BRIDGE_RE.test(roleText.slice(targetPos))
      ) {
        targetPos = -1;
      }
      const postInner = POST_PAREN_NOTE_RE.exec(seg.slice(valEnd))?.[1];
      const postActual = Boolean(postInner && isActualRoleNote(postInner));
      const postTarget = !postActual && actualPos < 0 && Boolean(postInner && isTargetRoleNote(postInner));
      let role: "historical" | "target" | "actual";
      if (postActual || (actualPos >= 0 && actualPos > targetPos && !cmpOp)) {
        role = "actual";
      } else if (postTarget || targetPos >= 0 || Boolean(cmpOp)) {
        role = "target";
      } else if (PRE_MARKER_RE.test(roleText) && !POST_MARKER_RE.test(roleText)) {
        role = "historical";
      } else {
        role = "actual";
      }

      const isBad = isZeroWord
        ? polarity === "pass"
        : polarity === "fail"
          ? compareExactDecimals(pctStr!, "0") > 0
          : compareExactDecimals(pctStr!, "100") < 0;

      const scope = extractRateScope(enclosing ? `${outerBefore} ${localPrefix}` : outerBefore);
      if (role === "actual") {
        if (isBad) {
          hasPositiveFailureRate = true;
        } else if (scope === "") {
          pendingHistoricalScopes.delete("");
          if (lastHistoricalScope !== undefined) pendingHistoricalScopes.delete(lastHistoricalScope);
        } else {
          pendingHistoricalScopes.delete(scope);
          pendingHistoricalScopes.delete("");
        }
      } else if (role === "historical" && isBad) {
        pendingHistoricalScopes.add(scope);
        lastHistoricalScope = scope;
      }

      // Scrub fail-polarity spans from downstream text so resolved historical or 0% failure rates
      // never trip failure-word regexes, while keeping pass-polarity test phrases intact for evidence checks.
      if (polarity === "fail") {
        const labelInPrefix = RATE_LABEL_RE.exec(localPrefix);
        const labelInSuffix = suffixPol === "fail"
          ? (RATE_LABEL_RE.exec(localSuffix) ?? PCT_OUTCOME_FAIL_SUFFIX_RE.exec(localSuffix))
          : null;
        const scrubFrom = labelInPrefix ? clauseStart + labelInPrefix.index : valStart;
        const scrubTo = labelInSuffix ? valEnd + labelInSuffix.index + labelInSuffix[0].length : valEnd;
        scrubRanges.push([scrubFrom, scrubTo]);
      }
    }

    if (pendingHistoricalScopes.size > 0) hasPositiveFailureRate = true;

    if (!scrubRanges.length) {
      outParts.push(seg);
    } else {
      let rebuilt = "";
      let cur = 0;
      for (const [s, e] of scrubRanges) {
        if (s < cur) continue;
        rebuilt += seg.slice(cur, s) + " zero_err_ok ";
        cur = e;
      }
      rebuilt += seg.slice(cur);
      outParts.push(rebuilt);
    }
  }

  const afterZero = outParts.join("").replace(PURE_NEGATED_FAILURE_RE, " zero_err_ok ");
  return { scrubbed: afterZero, hasPositiveFailureRate };
}

const EN_FAIL_WORD_RE = /^(?:failed|failures?|errors?|errored)$/i;
const EN_ZERO_BENIGN_WORD_RE = /^(?:skipped|warnings?)$/i;
const EN_PASS_WORD_RE = /^(?:passed|passing|succeeded)$/i;
const ZH_FAIL_WORD_RE = /^(?:失败|未通过|不通过)$/u;
const ZH_ZERO_ONLY_FAIL_WORD_RE = /^(?:报错|错误|异常|问题|缺陷|跳过|告警)$/u;
const ZH_PASS_WORD_RE = /^(?:通过|成功)$/u;

const ZH_TEST_SUBJECT_RE = /(?:测试|单测|用例|断言|检查)/u;
const ZH_OBJ_ACTION_ERR_RE =
  /(?<!意外|非预期|未预期|未按预期|超预期|误|错误(?:地)?)(?:(?:校验|验证|检查|覆盖|测试|模拟)(?:了)?(?:预期)?|(?:捕获|拦截)(?:了)?(?:预期|期望)(?:的)?|(?:按预期|符合预期|如期|正常|成功|正确)[ \t]*(?:捕获|拦截|抛出|触发|返回|校验|验证)(?:了)?)[ \t]*(?:报错|错误|异常)/u;
const ZH_RUNTIME_CONSEQUENCE_RE = new RegExp(
  `^[ \\t，,、]*(?:并|且|进而|从而|随后|最终|结果|后)?[ \\t]*(?:导致|引起|造成|致使|(?:中断|崩溃|挂起)(?![ \\t]*[:：=]?[ \\t]*${ZERO_LITERAL_SRC})|退出(?!(?:[ \\t]*[:：=]?[ \\t]*${ZERO_LITERAL_SRC}|(?:码|代码|状态|状态码|值)[ \\t]*[:：=]?[ \\t]*${ZERO_LITERAL_SRC}))|(?:失败|未通过|不通过)(?![ \\t]*[:：=]?[ \\t]*${ZERO_LITERAL_SRC})(?!率|比|占比|比例))`,
  "u",
);
const ZH_ERR_COMPOUND_SUFFIX_SRC =
  "率|比|占比|比例|概率|码|代码|信息|消息|提示|文案|日志|栈|堆栈|类型|种类|分支|路径|处理|恢复|兜底|边界|场景|重试|回退|注入|捕获|拦截|对象|类|枚举|字段|参数|响应|状态码|页|弹窗";

const HEADER_KEY_PREFIX_RE =
  /(?:^|[\s,，；;])(?<key>T-(?:[A-Z0-9]+-)*\d+|[A-Za-z_][\w-]*|[\p{Script=Han}]{1,8})[ \t]*[:：=][ \t]*$/u;
const METRIC_HEADER_KEY_RE =
  /^(?:T-(?:[A-Z0-9]+-)*\d+|tests?|specs?|cases?|assertions?|suites?|files?|results?|summary|status|report|output|total|vitest|jest|pytest|mocha|junit|unit|integration|regression|e2e|测试|单测|单元测试|集成测试|回归测试|验收测试|测试用例|用例|断言|测试结果|测试摘要|结果|摘要|验收|验证|核验|统计|总计|共计)$/iu;
const ID_OR_INDEX_PREFIX_RE =
  /(?:(?:^|[\s,，；;])(?:(?:test|case|spec|run|job|task|step|worker|shard)[ \t]+)?(?:id|idx|index|no\.?|num|number|code|line|step|stage|shard|worker|pid|编号|序号|索引|行号|步骤|分片|工单号|单号)(?:[ \t]*[:：=#][ \t]*|[ \t]+)|#[ \t]*)$/iu;
const ASSERTION_MISMATCH_TAIL_RE =
  /^[ \t]*[:：][ \t]*(?:(?<a>[+-]?\d+(?:\.\d+)?)[ \t]*(?<op>!==?|≠|<=|>=|<|>)[ \t]*(?<b>[+-]?\d+(?:\.\d+)?)|expected(?:[ \t]+(?:to[ \t]+be|is|was)(?=[ \t]+(?![,;]|$)|[ \t]*[:=]))?[ \t]*[:=]?[ \t]*(?<exp>[^,\s;]+)[ \t]*,?[ \t]*(?:but[ \t]+)?(?:actual|got|received)(?:[ \t]+(?:is|was)(?=[ \t]+(?![,;]|$)|[ \t]*[:=]))?[ \t]*[:=]?[ \t]*(?<act>[^,\s;]+)|(?:预期|期望)(?:值|结果)?(?:[ \t]*[:：=][ \t]*|(?:为|是)[ \t]*[:：=][ \t]*|(?:为|是)(?![ \t]*(?:[，,;。；]|$))[ \t]*|[ \t]+)(?<zhExp>[^，,;\s。；]+)[ \t]*[，,;]?[ \t]*(?:但|而|却)?[ \t]*(?:实际|实测|得到|返回)(?:值|结果)?(?:[ \t]*[:：=][ \t]*|(?:为|是)[ \t]*[:：=][ \t]*|(?:为|是)(?![ \t]*(?:[，,;。；]|$))[ \t]*|[ \t]+)(?<zhAct>[^，,;\s。；]+)|(?<hardErr>assertionerror\b|mismatch\b))/iu;
const PLAIN_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;

function compareExactDecimals(a: string, b: string): -1 | 0 | 1 {
  const parse = (s: string) => {
    const neg = s.startsWith("-");
    const [intRaw = "0", fracRaw = ""] = s.replace(/^[+-]/, "").split(".");
    return { neg, intPart: intRaw.replace(/^0+(?=\d)/, ""), fracRaw };
  };
  const pa = parse(a), pb = parse(b);
  const scale = Math.max(pa.fracRaw.length, pb.fracRaw.length);
  const magA = BigInt(pa.intPart + pa.fracRaw.padEnd(scale, "0"));
  const magB = BigInt(pb.intPart + pb.fracRaw.padEnd(scale, "0"));
  const valA = magA === 0n ? 0n : pa.neg ? -magA : magA;
  const valB = magB === 0n ? 0n : pb.neg ? -magB : magB;
  return valA < valB ? -1 : valA > valB ? 1 : 0;
}

function hasAssertionMismatchTail(tail: string): boolean {
  const m = ASSERTION_MISMATCH_TAIL_RE.exec(tail);
  if (!m?.groups) return false;
  const { a, op, b, exp, act, zhExp, zhAct, hardErr } = m.groups;
  if (hardErr) return true;
  if (op) {
    if (op.startsWith("!") || op === "≠") return true;
    if (a !== undefined && b !== undefined && PLAIN_NUMBER_RE.test(a) && PLAIN_NUMBER_RE.test(b)) {
      const cmp = compareExactDecimals(a, b);
      if (op === "<") return cmp < 0;
      if (op === ">") return cmp > 0;
      if (op === "<=") return cmp <= 0;
      if (op === ">=") return cmp >= 0;
    }
    return true;
  }
  const lhs = (exp ?? zhExp)?.replace(/[。；;，,.!?！？]+$/u, "");
  const rhs = (act ?? zhAct)?.replace(/[。；;，,.!?！？]+$/u, "");
  if (lhs === undefined || rhs === undefined) return false;
  if (PLAIN_NUMBER_RE.test(lhs) && PLAIN_NUMBER_RE.test(rhs)) return compareExactDecimals(lhs, rhs) !== 0;
  return lhs !== rhs;
}
const TRAILING_KV_VALUE_RE = /^[ \t]*[:：=][ \t]*(?<val>\d+)(?![ \t]*(?:%|!==?|===?|<=|>=|<|>))/;
const TRAILING_BARE_NUM_RE = /^[ \t]+\d+(?!\d)(?![ \t]*(?:%|!==?|===?|<=|>=|<|>))/;
const EN_TEST_NOUN_RE = /\b(?:unit|integration|regression|e2e|tests?|specs?|cases?|assertions?|checks?|build|suites?)\b/i;

const WRAPPED_METRIC_NEWLINE_RE =
  /((?<![A-Za-z0-9_.-])\d+(?:[ \t]+(?:unit|integration|regression|e2e|tests?|specs?|cases?|assertions?|checks?|build|suites?)){0,3})[ \t]*\r?\n[ \t]*(?=(?:(?:unit|integration|regression|e2e|tests?|specs?|cases?|assertions?|checks?|build|suites?)[ \t]+){0,3}(?:failed|failures?(?![ \t]*(?:rates?|ratios?)\b)|errors?(?![ \t]*(?:rates?|ratios?)\b)|passed|passing|succeeded|skipped|warnings?|total|ran|run|executed|pending|todo|timed?[ \t]*out|timeouts?)\b)|((?<![A-Za-z0-9_.-])\d+[ \t]*(?:个|条|项|处|次)?[ \t]*(?:[\p{Script=Han}A-Za-z]){0,8})[ \t]*\r?\n[ \t]*(?=(?:执行|运行|验证|检查|断言)?(?:失败|未通过|不通过|报错|通过|成功|跳过|超时)(?!率|比|占比|比例|概率))/giu;

/** Joins single-newline-wrapped metric expressions (e.g. `1 test\nfailed`, `1\nfailed`, `1 个用例\n执行失败`) into single-space form. */
export function normalizeWrappedMetricNewlines(text: string): string {
  return text.replace(WRAPPED_METRIC_NEWLINE_RE, (_m, enPrefix?: string, zhPrefix?: string) => `${enPrefix ?? zhPrefix ?? ""} `);
}

// Consumes each metric in one left-to-right pass so tokens bound to one metric can NEVER be re-bound
// across adjacent metrics (e.g. "1 test\nfailed 0 skipped 13 total", "1 test failed: 0 != 1",
// "retries: 0 failed: 1", "case-1 failed 0 skipped 13 total", "passed=0 failed=1", "12 tests passed, 1failed").
const SINGLE_PASS_METRIC_RE = new RegExp(
  [
    // 0. Named identifier subject failure predicate (e.g. "case-1 failed 0 skipped 13 total")
    "\\b(?<enSubj>[A-Za-z][A-Za-z0-9_./-]*-[A-Za-z0-9_.-]+)[ \\t]+(?<enSubjFail>failed|errored)\\b(?![ \\t]*[:=][ \\t]*0\\b(?![ \\t]*(?:!==?|===?|<=|>=|<|>)))",
    // 1. Count-first English — avoids stealing `=N` key-values or rate nouns, while keeping `1 test failed: 0 != 1` bound as count-first failure!
    "(?<![A-Za-z0-9_.-])(?<enC1>\\d+)(?!%)(?:(?:[ \\t]+(?:unit|integration|regression|e2e|tests?|specs?|cases?|assertions?|checks?|build|suites?)){1,3}[ \\t]+|[ \\t]*)(?<enS1>failed|failures?|errors?|passed|passing|succeeded|skipped|warnings?|total|ran|run|executed|pending|todo|timed?[ \\t]*out|timeouts?)\\b(?![ \\t]*(?:=[ \\t]*\\d|(?:rates?|ratios?)\\b))",
    // 2. Count-first Chinese (excludes compound business nouns like 错误码/失败率 and explicit `=N` keys)
    `(?<![A-Za-z0-9_.-])(?<zhC1>\\d+)(?!%)[ \\t]*(?:个|条|项|处|次)?[ \\t]*(?:(?!(?:无|零|没|非|未|不|通过|成功|跳过|失败|报错|超时|告警|执行|运行))[\\p{Script=Han}A-Za-z]){0,8}[ \\t]*(?:(?:执行|运行|验证|检查|断言)[ \\t]*)?(?<zhS1>失败|未通过|不通过|报错|错误|异常|问题|缺陷|通过|成功|跳过|超时|告警|执行|运行)(?!${ZH_ERR_COMPOUND_SUFFIX_SRC}|[ \\t]*=[ \\t]*\\d)`,
    // 3. Label-first English (e.g. "failed=0", "failed: 0", "passed 12 failed 0 skipped 0") — excludes comparison expressions like `0 != 1`
    "\\b(?<enS2>failed|failures?|errors?|passed|passing|succeeded|skipped|warnings?|total|ran|run|executed|pending|todo|timeouts?)(?<enSep>[ \\t]*[:=]?[ \\t]*)(?<enC2>\\d+)\\b(?![ \\t]*(?:%|!==?|===?|<=|>=|<|>))",
    // 4. Label-first Chinese (e.g. "通过 12 失败 0 跳过 0", "失败 1 个", "测试失败：0") — excludes compound nouns & comparisons
    `(?<zhS2>失败|未通过|不通过|报错|错误|异常|问题|缺陷|通过|成功|跳过|超时|告警|执行|运行)(?!${ZH_ERR_COMPOUND_SUFFIX_SRC})(?<zhSep>[ \\t]*[:：=]?[ \\t]*)(?<zhC2>\\d+)(?!\\d)(?![ \\t]*(?:%|!==?|===?|<=|>=|<|>))[ \\t]*(?:个|条|项|处|次)?`,
  ].join("|"),
  "giu",
);

const EN_TAIL_RUN_RE =
  /^(?:[ \t]+(?:(?:unit|integration|regression|e2e|tests?|specs?|cases?|assertions?|checks?|build|suites?)[ \t]+){0,2}(?<status>failed|failures?|errors?|passed|passing|succeeded|skipped|warnings?|total|ran|run|executed|pending|todo|timed?[ \t]*out|timeouts?)\b|[ \t]*[:=][ \t]*(?<num>\d+)\b(?!%)|[ \t]+(?<num2>\d+)\b(?!%))/iu;
const ZH_TAIL_RUN_RE =
  /^[ \t]*(?:(?:个|条|项|处|次)?[ \t]*(?:(?:单元|集成|回归|验收|测试|单测|核心)?(?:测试|单测|用例|套件))?[ \t]*(?:执行|运行)?(?<status>失败|未通过|不通过|报错|错误|异常|问题|缺陷|通过|成功|跳过|超时|告警|执行|运行)|[:：=]?[ \t]*(?<num>\d+)(?!\d|%)[ \t]*(?:个|条|项|处|次)?)/u;

/**
 * Parity check for label-first matches (`failed 0` / `passed=12` / `通过 12` / `测试失败：0`):
 * If the contiguous same-clause tail immediately after `<N>` begins with a `<status>` token,
 * `<N>` may bind to the preceding label ONLY IF the trailing run has balanced `(L, N)` pairs
 * (e.g. `failed=0 skipped=0` -> 2L/2N = balanced; `skipped 13 total` -> 2L/1N = unbalanced; `个通过` -> 1L/0N = unbalanced).
 */
function isLabelFirstTailBalanced(tail: string, isZh: boolean): boolean {
  const re = isZh ? ZH_TAIL_RUN_RE : EN_TAIL_RUN_RE;
  let rest = tail;
  const first = re.exec(rest);
  if (!first?.groups?.status) return true;
  let labels = 0;
  let nums = 0;
  let cur: RegExpExecArray | null = first;
  while (cur && cur[0].length > 0) {
    if (cur.groups?.status) labels++;
    else if (cur.groups?.num !== undefined || cur.groups?.num2 !== undefined) nums++;
    rest = rest.slice(cur[0].length);
    cur = re.exec(rest);
  }
  return labels === nums;
}

export interface MetricScanSummary {
  sanitized: string;
  hasPositiveFailure: boolean;
  positivePassCount: number;
}

export function scanAndSanitizeMetrics(raw: string): MetricScanSummary {
  const rateEval = evaluateFailureRates(normalizeWrappedMetricNewlines(raw));
  const exitEval = evaluateExitCodes(rateEval.scrubbed);
  const pre = exitEval.scrubbed;
  let hasPositiveFailure = rateEval.hasPositiveFailureRate || exitEval.hasNonzeroExit;
  let positivePassCount = 0;
  const out: string[] = [];
  let cursor = 0;
  SINGLE_PASS_METRIC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SINGLE_PASS_METRIC_RE.exec(pre)) !== null) {
    const g = m.groups ?? {};
    const full = m[0];
    const start = m.index;
    const end = start + full.length;
    if (g.enSubjFail) {
      hasPositiveFailure = true;
      out.push(pre.slice(cursor, end));
      cursor = end;
      continue;
    }
    const isLabelFirst = g.enC2 !== undefined || g.zhC2 !== undefined;
    if (isLabelFirst) {
      const sep = g.enSep ?? g.zhSep ?? "";
      const isZh = g.zhC2 !== undefined;
      const tail = pre.slice(end);
      if (!sep.includes("=") && !isLabelFirstTailBalanced(tail, isZh)) {
        // Leave `<N>` for the following count-first metric (e.g. `0 skipped` or `0 个通过`).
        const labelLen = (g.enS2 ?? g.zhS2 ?? "").length + sep.length;
        const nextPos = Math.max(start + 1, start + labelLen);
        out.push(pre.slice(cursor, nextPos));
        cursor = nextPos;
        SINGLE_PASS_METRIC_RE.lastIndex = nextPos;
        continue;
      }
    }
    const countStr = g.enC1 ?? g.zhC1 ?? g.enC2 ?? g.zhC2;
    const status = (g.enS1 ?? g.zhS1 ?? g.enS2 ?? g.zhS2 ?? "").trim();
    const count = countStr !== undefined ? Number(countStr) : NaN;
    const tailAfter = pre.slice(end);
    const isHardFailStatus = EN_FAIL_WORD_RE.test(status) || ZH_FAIL_WORD_RE.test(status) || /^(?:报错|错误|异常)$/u.test(status);
    if (!isLabelFirst && countStr !== undefined && Number.isFinite(count)) {
      // A failure status followed by a real assertion inequality/mismatch (e.g. `1 != 0`, `expected 0, actual 1`) is a real failure,
      // while equal confirmation details on explicit zero counts (`0 tests failed: expected 0, actual 0`) stay benign (`#142` Row 7b).
      if (isHardFailStatus && hasAssertionMismatchTail(tailAfter)) {
        hasPositiveFailure = true;
        out.push(pre.slice(cursor, end));
        cursor = end;
        continue;
      }
      const hasExplicitTestNoun = g.enC1 !== undefined ? EN_TEST_NOUN_RE.test(full) : ZH_TEST_SUBJECT_RE.test(full);
      if (!hasExplicitTestNoun) {
        const isZh = g.zhC1 !== undefined;
        const beforeStart = pre.slice(0, start);
        const prevKey = HEADER_KEY_PREFIX_RE.exec(beforeStart)?.groups?.key;
        const precededByNonHeaderKey = Boolean(prevKey && !METRIC_HEADER_KEY_RE.test(prevKey));
        const trailingKv = TRAILING_KV_VALUE_RE.exec(tailAfter);
        const trailingVal = trailingKv?.groups?.val !== undefined ? Number(trailingKv.groups.val) : NaN;
        const trailingBare = !trailingKv && precededByNonHeaderKey ? TRAILING_BARE_NUM_RE.exec(tailAfter) : null;
        const hasRightConflict =
          (trailingKv !== null && (precededByNonHeaderKey || count === 0 || trailingVal > 0))
          || (trailingBare !== null && isLabelFirstTailBalanced(tailAfter.slice(trailingBare[0].length), isZh));
        if (hasRightConflict) {
          const nextPos = start + countStr.length;
          out.push(pre.slice(cursor, nextPos));
          cursor = nextPos;
          SINGLE_PASS_METRIC_RE.lastIndex = nextPos;
          continue;
        }
        // Identifier/index key ownership (`Test ID: 0 failed`, `Case #0 failed`, `编号：0 失败`): `<N>` is an ID, never a zero count!
        if (ID_OR_INDEX_PREFIX_RE.test(beforeStart)) {
          if (isHardFailStatus) hasPositiveFailure = true;
          out.push(pre.slice(cursor, end));
          cursor = end;
          continue;
        }
      }
    }
    out.push(pre.slice(cursor, start));
    if (!Number.isFinite(count)) {
      out.push(full);
    } else if (EN_FAIL_WORD_RE.test(status) || ZH_FAIL_WORD_RE.test(status)) {
      if (count > 0) {
        hasPositiveFailure = true;
        out.push(full);
      } else {
        out.push(" zero_err_ok ");
      }
    } else if (ZH_ZERO_ONLY_FAIL_WORD_RE.test(status) || EN_ZERO_BENIGN_WORD_RE.test(status)) {
      if (count === 0) {
        out.push(" zero_err_ok ");
      } else {
        // Positive error/exception counts paired with test/case/assertion subjects (e.g. "1 个断言报错") are hard failures,
        // while verb-object assertions testing error handling (e.g. "新增 1 个断言校验错误码") stay benign (`#130` Row 5).
        if (
          g.zhC1 !== undefined
          && /^(?:报错|错误|异常)$/u.test(status)
          && ZH_TEST_SUBJECT_RE.test(full)
          && (!ZH_OBJ_ACTION_ERR_RE.test(full) || ZH_RUNTIME_CONSEQUENCE_RE.test(pre.slice(end)))
        ) {
          hasPositiveFailure = true;
        }
        out.push(full);
      }
    } else {
      if ((EN_PASS_WORD_RE.test(status) || ZH_PASS_WORD_RE.test(status)) && count > 0) positivePassCount += count;
      out.push(full);
    }
    cursor = end;
  }
  out.push(pre.slice(cursor));
  return { sanitized: out.join(""), hasPositiveFailure, positivePassCount };
}

export function sanitizeBenignZeroFailureTokens(clause: string): string {
  return scanAndSanitizeMetrics(clause).sanitized;
}

const FILE_SUMMARY_SUBITEM_RE = /(?:(?:test[ \t]+)?(?:files?|suites?)|测试文件|测试套件)/iu;
const FILE_SUMMARY_START_RE =
  /^(?:(?:\[[^\]\r\n]{1,32}\][ \t]*)*(?:(?:vitest|jest|pytest|mocha|runner|ci|测试结果|测试摘要)[ \t]*[:：][ \t]*)?)(?:[-*•✓✔×✗❯][ \t]*)?(?:(?:(?:test[ \t]+)?(?:files?|suites?)|测试文件|测试套件)(?=[ \t]*[:：=\d])|\d+[ \t]*(?:(?:个|条|项)?[ \t]*(?:测试文件|测试套件)|(?:test[ \t]+)?(?:files?|suites?))\b)/iu;
const CASE_LEVEL_SUBJECT_RE =
  /\b(?:tests?|specs?|cases?|assertions?)\b(?![ \t]+(?:files?|suites?)\b)|(?:单元测试|集成测试|回归测试|端到端测试|验收测试|测试用例|单测|用例|断言|类型检查|typecheck)|测试(?!文件|套件)/iu;
const PAREN_WITH_COUNT_RE = /([（(])((?:[^()（）\r\n]|[（(]\s*\d+\s*[)）])+)([)）])/gu;

function stripParentheticalFileSummaries(text: string): string {
  let cur = text;
  for (let pass = 0; pass < 3; pass++) {
    const next = cur.replace(PAREN_WITH_COUNT_RE, (full, open: string, inner: string, close: string) => {
      if (!FILE_SUMMARY_SUBITEM_RE.test(inner)) return full;
      const kept: string[] = [];
      let inFile = false;
      for (const rawSub of inner.split(/[，,；;|/]+/u)) {
        const s = rawSub.trim();
        if (!s) continue;
        if (FILE_SUMMARY_SUBITEM_RE.test(s)) {
          const inline = /\bTests?[ \t]*(?:[:=]|\d)|测试用例[ \t]*(?:[:：]|\d)/iu.exec(s);
          if (inline && inline.index > 0) { inFile = false; kept.push(s.slice(inline.index).trim()); }
          else inFile = true;
          continue;
        }
        if (inFile && !CASE_LEVEL_SUBJECT_RE.test(s)) continue;
        inFile = false;
        kept.push(s);
      }
      return kept.length ? `${open}${kept.join("，")}${close}` : " ";
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * Strips file/suite sub-items inside parentheses (running the same `inFile` state machine so
 * `(Test Files: 1 skipped | 1 passed)` clears completely while `（12 个用例通过，1 个测试文件）` keeps case evidence)
 * and standalone file/suite summary segments (including `[vitest] ...`).
 */
export function stripFileAndSuiteSummarySegments(text: string): string {
  const withoutParens = stripParentheticalFileSummaries(text);
  const lines: string[] = [];
  for (const sent of withoutParens.split(/[\r\n。；;]+/u)) {
    const kept: string[] = [];
    let inFile = false;
    for (const rawPart of sent.split(/[，,]+/u)) {
      const p = rawPart.trim();
      if (!p) continue;
      if (FILE_SUMMARY_START_RE.test(p)) {
        const inline = /\bTests?[ \t]*(?:[:=]|\d)|测试用例[ \t]*(?:[:：]|\d)/iu.exec(p);
        if (inline && inline.index > 0) { inFile = false; kept.push(p.slice(inline.index).trim()); }
        else inFile = true;
        continue;
      }
      if (inFile && !CASE_LEVEL_SUBJECT_RE.test(p)) continue;
      inFile = false;
      kept.push(p);
    }
    if (kept.length) lines.push(kept.join("，"));
  }
  return lines.join("\n");
}
