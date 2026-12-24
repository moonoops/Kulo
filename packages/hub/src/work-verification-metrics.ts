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
  `(?:(?<!(?:未达|不达|未符合|不符合|不符|低于|高于|超出|偏离|违背|未满足|不满足|按|符合|合乎|如|达到|满足|契合)[ \\t]*)(?:目标|预期|期望|要求|标准)(?![ \\t]*(?:不符|不一致|不同|相反|有误|有偏差|有差距|落空|未达|未满足|${COUNT_FIELD_TAIL_SRC}|(?:失败|未通过|不通过|成功|通过)(?!(?:率|比|占比|比例))))|计划(?!${COUNT_FIELD_TAIL_SRC})|阈值|上限|下限|最低|不低于|至少|\\b(?<!(?:below|under|above|exceed(?:s|ed|ing)?|miss(?:es|ed|ing)?|fell[ \\t]+short[ \\t]+of|not[ \\t]+meet(?:ing)?|failed[ \\t]+to[ \\t]+meet|as)[ \\t]+)(?:target|goal|expected|planned|required|threshold|sla|min(?:imum)?)(?![ \\t]+(?:not[ \\t]+met|missed|failed|mismatch|to[ \\t]+(?:pass|succeed)|count[ \\t]*[:=][ \\t]*\\d))\\b)`,
  "iu",
);
const ACTUAL_RATE_MARKER_RE = /(?:实际|实测|最终|最后|末次|\bactual(?:ly)?\b|\bmeasured\b|\bfinal(?:ly)?\b)/iu;
const OTHER_METRIC_RATE_NOUN_RE =
  /(?:率|比|占比|比例)|\b(?:rates?|ratios?|coverage|utilization|percentile)\b/iu;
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
  /(?:[，,\r\n|]|[ \t]+\/[ \t]+|(?<!\d)\/|\/(?!\d)|\/(?=\d+[ \t]*(?:个|条|项|处|次)?[ \t]*(?:通过|失败|跳过|测试|单测|用例|断言|\b(?:passed|failed|skipped|tests?|cases?)\b))|->|→|=>|但(?:是)?|不过|然而|却|(?:^|[ \t]+)(?:且|并且|同时|以及|\band\b|\bwhile\b)[ \t]*|\b(?:but|however|yet)\b)/giu;
const CLOSED_PAREN_RE = /[（(\[【]([^()（）\[\]【】]*)[)）\]】]/gu;
const PURE_PAREN_QUALIFIER_RE =
  /^[ \t]*(?:目标|预期|期望|计划|要求|标准|实际|实测|target|goal|expected|planned|required|actual|measured)[ \t]*$/iu;

function stripIndependentClosedParens(text: string): string {
  return text.replace(CLOSED_PAREN_RE, (full, inner: string) =>
    PURE_PAREN_QUALIFIER_RE.test(inner) ? full : " ",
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

function unclosedParenTail(text: string): { before: string; inside: string } | undefined {
  const idx = Math.max(text.lastIndexOf("（"), text.lastIndexOf("("), text.lastIndexOf("["), text.lastIndexOf("【"));
  return idx >= 0 ? { before: text.slice(0, idx), inside: text.slice(idx + 1) } : undefined;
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
        const between = seg.slice(lastOuterScanPos, scanEnd);
        CLAUSE_SPLIT_BEFORE_RE.lastIndex = 0;
        let sep: RegExpExecArray | null;
        while ((sep = CLAUSE_SPLIT_BEFORE_RE.exec(between)) !== null) {
          const absPos = lastOuterScanPos + sep.index;
          if (!findEnclosingSpan(closedParenSpans, absPos)) outerClauseStart = absPos + sep[0].length;
        }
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
        const innerBetween = seg.slice(innerLastPos, start);
        CLAUSE_SPLIT_BEFORE_RE.lastIndex = 0;
        let inSep: RegExpExecArray | null;
        while ((inSep = CLAUSE_SPLIT_BEFORE_RE.exec(innerBetween)) !== null) {
          innerClauseStart = innerLastPos + inSep.index + inSep[0].length;
        }
        const insidePrefix = seg.slice(innerClauseStart, start);
        innerClauseStart = end;
        innerLastPos = end;
        const inHasRole =
          ACTUAL_RATE_MARKER_RE.test(insidePrefix) || TARGET_RATE_QUALIFIER_RE.test(insidePrefix)
          || PRE_MARKER_RE.test(insidePrefix) || POST_MARKER_RE.test(insidePrefix);
        if (inHasRole) parenSawInnerRole = true;
        roleText = inHasRole || parenSawInnerRole ? insidePrefix : outerBefore;
        scopeText = `${outerBefore} ${insidePrefix}`;
      } else {
        roleText = outerBefore;
        scopeText = outerBefore;
        outerClauseStart = end;
        lastOuterScanPos = end;
      }
      const actualPos = lastRegexEnd(ACTUAL_RATE_MARKER_RE, roleText);
      const targetPos = lastRegexEnd(TARGET_RATE_QUALIFIER_RE, roleText);
      const isTarget = targetPos >= 0 && actualPos <= targetPos;
      const isHistorical = !isTarget && actualPos < 0 && PRE_MARKER_RE.test(roleText) && !POST_MARKER_RE.test(roleText);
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
    let activeParenOpen = -1;
    let innerLastPos = 0;
    let innerClauseStart = 0;
    let innerLastPolarity: "fail" | "pass" | undefined;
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
        const between = seg.slice(lastOuterScanPos, scanEnd);
        if (ASSERTION_CONTEXT_BREAK_RE.test(between)) lastPolarity = undefined;
        CLAUSE_SPLIT_BEFORE_RE.lastIndex = 0;
        let sepMatch: RegExpExecArray | null;
        while ((sepMatch = CLAUSE_SPLIT_BEFORE_RE.exec(between)) !== null) {
          const absPos = lastOuterScanPos + sepMatch.index;
          if (!findEnclosingSpan(closedParenSpans, absPos)) outerClauseStart = absPos + sepMatch[0].length;
        }
        lastOuterScanPos = scanEnd;
      }

      if (enclosing) {
        if (enclosing[0] !== activeParenOpen) {
          activeParenOpen = enclosing[0];
          innerLastPos = enclosing[0] + 1;
          innerClauseStart = enclosing[0] + 1;
          innerLastPolarity = undefined;
          parenHasOwnMetricLabel = false;
          parenSawInnerRole = false;
        }
        const innerBetween = seg.slice(innerLastPos, valStart);
        if (ASSERTION_CONTEXT_BREAK_RE.test(innerBetween)) innerLastPolarity = undefined;
        CLAUSE_SPLIT_BEFORE_RE.lastIndex = 0;
        let inSep: RegExpExecArray | null;
        while ((inSep = CLAUSE_SPLIT_BEFORE_RE.exec(innerBetween)) !== null) {
          innerClauseStart = innerLastPos + inSep.index + inSep[0].length;
        }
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
      const insideIsOtherMetric = enclosing && insidePol === undefined && OTHER_METRIC_RATE_NOUN_RE.test(localPrefix);
      if (enclosing && (insidePol !== undefined || insideIsOtherMetric)) parenHasOwnMetricLabel = true;
      const fallbackRawPol = !enclosing && outerPol === undefined ? detectLabel(rawOuterToVal, allowGenSuccess) : undefined;
      const prefixPol = enclosing
        ? (insideIsOtherMetric ? undefined : (insidePol ?? (!parenHasOwnMetricLabel ? outerPol : undefined)))
        : (outerPol ?? fallbackRawPol);
      const suffixPol = prefixPol === undefined && !isZeroWord ? detectLabel(localSuffix, false) : undefined;
      const explicitPolarity = prefixPol ?? suffixPol;

      let polarity: "fail" | "pass" | undefined = explicitPolarity;
      if (!polarity) {
        const prefixForOther = enclosing ? localPrefix : outerBefore;
        if (OTHER_METRIC_RATE_NOUN_RE.test(prefixForOther) || OTHER_METRIC_RATE_NOUN_RE.test(localSuffix)) {
          if (enclosing) innerLastPolarity = undefined;
          else lastPolarity = undefined;
          continue;
        }
        const canInherit = !isZeroWord
          ? (POST_MARKER_RE.test(prefixForOther) || ACTUAL_RATE_MARKER_RE.test(prefixForOther) || TARGET_RATE_QUALIFIER_RE.test(prefixForOther))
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
          || PRE_MARKER_RE.test(localPrefix) || POST_MARKER_RE.test(localPrefix);
        if (inHasRole) parenSawInnerRole = true;
        roleText = inHasRole || parenSawInnerRole ? localPrefix : outerBefore;
      } else {
        roleText = outerPol === undefined && fallbackRawPol !== undefined ? rawOuterToVal : outerBefore;
      }
      const cmpOp = /(>=|≥|>|不低于|至少)[ \t]*$/u.exec(localPrefix)?.[1];
      const actualPos = lastRegexEnd(ACTUAL_RATE_MARKER_RE, roleText);
      const targetPos = lastRegexEnd(TARGET_RATE_QUALIFIER_RE, roleText);
      let role: "historical" | "target" | "actual";
      if (actualPos >= 0 && actualPos > targetPos && !cmpOp) {
        role = "actual";
      } else if (targetPos >= 0 || Boolean(cmpOp)) {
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
        const labelInSuffix = suffixPol === "fail" ? RATE_LABEL_RE.exec(localSuffix) : null;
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

const PARTIAL_QUANTIFIER_PREFIX_RE = /(?:其中|部分|仅(?:有)?|只(?:有)?|当中|里面|\b(?:some|part|only)\s+of\b)/iu;
const WHOLE_GROUP_ANY_LEN_RE =
  /(?:(?:全部|所有|以上(?:全部|所有)|上述(?:全部|所有))\s*(?:任务|工单|子任务|委派|事项|结果|成果|阶段)|\ball\s+(?:of\s+(?:the\s+|these\s+)?)?(?:tasks?|tickets?|subtasks?|assignments?|results?|stages?)\b)/iu;
const WHOLE_GROUP_TWO_RE =
  /(?:(?<!第)(?:两|双)\s*单|(?<!第)(?:两|双)\s*(?:个|项|部分|边)\s*(?:任务|工单|子任务|委派|事项|结果|成果)|\bboth\s+(?:of\s+(?:the\s+|these\s+)?)?(?:tasks?|tickets?|items?|subtasks?|assignments?|results?)\b)/iu;
const WHOLE_GROUP_THREE_RE =
  /(?:(?<!第)三\s*单|(?<!第)三\s*(?:个|项|部分)\s*(?:任务|工单|子任务|委派|事项|结果|成果)|\ball\s+(?:3|three)\s+(?:tasks?|tickets?|subtasks?|assignments?|results?)\b)/iu;
const BARE_PLURAL_TWO_RE = /(?:两者|二者|双方|\bboth\b)/iu;
const BARE_PLURAL_THREE_RE = /三者/u;
const NON_TICKET_PLURAL_NP_RE = /(?:两|二|双|三)\s*(?:个|项|条|种|处|路|套|组|端|方)(?!\s*(?:任务|工单|子任务|委派|事项))/u;
const UNBOUNDED_ALL_AFFIRM_RE =
  /(?:均已|都已|均通过|都通过)(?:\s*(?:正式)?(?:交付|发布|完成|通过|合入|上线|结清|核验))?|\bboth\s+(?:are|have\s+been|were)\s+(?:delivered|completed?|done|ready|approved|passed|shipped)\b/iu;

/**
 * Resolves clause-level group quantifiers & plural anaphora (`两单` / `三单` / `两者`) against `groupIds`
 * and ordered `mentionedHistory`, enforcing exact cardinality and blocking non-ticket plural nouns (`两个接口`).
 */
export function resolveCombinedGroupQuantifierTargets(
  clause: string,
  groupIds: readonly string[],
  mentionedHistory: readonly string[],
  prevClauseText: string,
): Set<string> | undefined {
  if (groupIds.length < 2 || PARTIAL_QUANTIFIER_PREFIX_RE.test(clause)) return undefined;
  if (WHOLE_GROUP_ANY_LEN_RE.test(clause)) return new Set(groupIds);
  const ticketK = WHOLE_GROUP_TWO_RE.test(clause) ? 2 : WHOLE_GROUP_THREE_RE.test(clause) ? 3 : 0;
  if (ticketK > 0) {
    if (groupIds.length === ticketK) return new Set(groupIds);
    if (groupIds.length > ticketK && mentionedHistory.length >= ticketK) return new Set(mentionedHistory.slice(-ticketK));
    return undefined;
  }
  const bareK = BARE_PLURAL_TWO_RE.test(clause) ? 2 : BARE_PLURAL_THREE_RE.test(clause) ? 3 : 0;
  if (bareK > 0 && mentionedHistory.length >= bareK && !NON_TICKET_PLURAL_NP_RE.test(prevClauseText)) {
    return new Set(mentionedHistory.slice(-bareK));
  }
  return undefined;
}

/** Cardinality-aware fallback whole-group affirmation (`!anyExplicit` branch), blocking partial phrases like `其中两单`. */
export function matchesFallbackWholeGroupAffirm(text: string, groupLen: number): boolean {
  if (groupLen < 2 || PARTIAL_QUANTIFIER_PREFIX_RE.test(text)) return false;
  if (WHOLE_GROUP_TWO_RE.test(text) || BARE_PLURAL_TWO_RE.test(text)) return groupLen === 2;
  if (WHOLE_GROUP_THREE_RE.test(text) || BARE_PLURAL_THREE_RE.test(text)) return groupLen === 3;
  return WHOLE_GROUP_ANY_LEN_RE.test(text) || UNBOUNDED_ALL_AFFIRM_RE.test(text);
}
