/**
 * Pure single-pass left-to-right metric scanner & file-summary sub-span stripper
 * for work verification and delivery settlement (`#110` Row 5 & Row 7).
 */

const PURE_NEGATED_FAILURE_RE =
  /\b(?:no|without)\s+(?:any\s+)?(?:(?:test|build|check|known|blocking)\s+)?(?:failures?|failed\s+(?:tests?|cases?|checks?|builds?)|errors?|issues?|problems?|defects?|bugs?)\b|(?:无|零|没有|没|未发现|未见|不存在|不含)[ \t]*(?:任何)?[ \t]*(?:测试|单测|用例|检查|构建|遗留|明显|其他)?[ \t]*(?:失败|未通过|不通过|报错|错误|异常|告警|问题|缺陷)/giu;

const EN_FAIL_WORD_RE = /^(?:failed|failures?|errors?)$/i;
const EN_ZERO_BENIGN_WORD_RE = /^(?:skipped|warnings?)$/i;
const EN_PASS_WORD_RE = /^(?:passed|passing|succeeded)$/i;
const ZH_FAIL_WORD_RE = /^(?:失败|未通过|不通过)$/u;
const ZH_ZERO_ONLY_FAIL_WORD_RE = /^(?:报错|错误|异常|问题|缺陷|跳过|告警)$/u;
const ZH_PASS_WORD_RE = /^(?:通过|成功)$/u;

const IDENTIFIER_REF_RE = /\b[A-Za-z][A-Za-z0-9_]*-(?:[A-Za-z0-9_]+-)*\d+\b/g;

// Consumes each (count, status) pair in one left-to-right pass so tokens bound to one metric
// can NEVER be re-bound across adjacent metrics (e.g. "1 failed 0 skipped", "1 个用例执行失败 0 个超时",
// "通过 12 失败 0 跳过 0", "12 passed, 1\nfailed").
const SINGLE_PASS_METRIC_RE = new RegExp(
  [
    // 1. Count-first English (allows a single line break such as "1\nfailed"; rejects identifier/decimal suffixes)
    "(?<![A-Za-z0-9_.-])(?<enC1>\\d+)(?!%)(?:[ \\t]*(?:\\r?\\n[ \\t]*)?)(?:(?:unit|integration|regression|e2e|tests?|specs?|cases?|assertions?|checks?|build|suites?)[ \\t]+){0,3}(?<enS1>failed|failures?|errors?|passed|passing|succeeded|skipped|warnings?|total|ran|run|executed|pending|todo|timed?[ \\t]*out|timeouts?)\\b",
    // 2. Count-first Chinese (e.g. "12 个单元测试通过", "1 个用例执行失败", "0 个超时", "0 个失败")
    "(?<![A-Za-z0-9_.-])(?<zhC1>\\d+)(?!%)[ \\t]*(?:个|条|项|处|次)?[ \\t]*(?:(?!(?:无|零|没|非|未|不|通过|成功|跳过|失败|报错|超时|告警|执行|运行))[\\p{Script=Han}A-Za-z]){0,8}(?:(?:执行|运行|验证|检查|断言)[ \\t]*)?(?<zhS1>失败|未通过|不通过|报错|错误|异常|问题|缺陷|通过|成功|跳过|超时|告警|执行|运行)",
    // 3. Label-first English (e.g. "failed: 0", "passed 12 failed 0 skipped 0")
    "\\b(?<enS2>failed|failures?|errors?|passed|passing|succeeded|skipped|warnings?|total|ran|run|executed|pending|todo|timeouts?)[ \\t]*[:=]?[ \\t]*(?<enC2>\\d+)\\b(?!%)(?![ \\t]+(?:(?:unit|integration|regression|e2e|tests?|specs?|cases?|assertions?|checks?)[ \\t]+){0,2}(?:passed|passing|succeeded|failed|failures?|errors?|skipped|warnings?|total|ran|run|executed|pending|todo|timed?[ \\t]*out|timeouts?)\\b(?![ \\t]*[:=]?[ \\t]*\\d))",
    // 4. Label-first Chinese (e.g. "通过 12 失败 0 跳过 0", "失败 1 个", "失败: 0")
    "(?<zhS2>失败|未通过|不通过|报错|错误|异常|问题|缺陷|通过|成功|跳过|超时|告警|执行|运行)[ \\t]*[:：=]?[ \\t]*(?<zhC2>\\d+)(?!\\d|%)(?![ \\t]*(?:个|条|项|处|次)?[ \\t]*(?:(?:单元|集成|回归|验收|测试|单测|核心)?(?:测试|单测|用例|套件))?[ \\t]*(?:执行|运行)?(?:通过|成功|失败|未通过|不通过|报错|跳过|超时|告警|执行|运行)(?![ \\t]*[:：=]?[ \\t]*\\d))[ \\t]*(?:个|条|项|处|次)?",
  ].join("|"),
  "giu",
);

export interface MetricScanSummary {
  sanitized: string;
  hasPositiveFailure: boolean;
  positivePassCount: number;
}

export function scanAndSanitizeMetrics(raw: string): MetricScanSummary {
  const pre = raw
    .replace(IDENTIFIER_REF_RE, " ticket_ref ")
    .replace(PURE_NEGATED_FAILURE_RE, " zero_err_ok ");
  let hasPositiveFailure = false;
  let positivePassCount = 0;
  const sanitized = pre.replace(SINGLE_PASS_METRIC_RE, (full, ...args) => {
    const groups = args[args.length - 1] as Record<string, string | undefined>;
    const countStr = groups.enC1 ?? groups.zhC1 ?? groups.enC2 ?? groups.zhC2;
    const status = (groups.enS1 ?? groups.zhS1 ?? groups.enS2 ?? groups.zhS2 ?? "").trim();
    const count = countStr !== undefined ? Number(countStr) : NaN;
    if (!Number.isFinite(count)) return full;
    if (EN_FAIL_WORD_RE.test(status) || ZH_FAIL_WORD_RE.test(status)) {
      if (count > 0) {
        hasPositiveFailure = true;
        return full;
      }
      return " zero_err_ok ";
    }
    if (ZH_ZERO_ONLY_FAIL_WORD_RE.test(status) || EN_ZERO_BENIGN_WORD_RE.test(status)) {
      return count === 0 ? " zero_err_ok " : full;
    }
    if ((EN_PASS_WORD_RE.test(status) || ZH_PASS_WORD_RE.test(status)) && count > 0) {
      positivePassCount += count;
    }
    return full;
  });
  return { sanitized, hasPositiveFailure, positivePassCount };
}

export function sanitizeBenignZeroFailureTokens(clause: string): string {
  return scanAndSanitizeMetrics(clause).sanitized;
}

const FILE_SUMMARY_SUBITEM_RE = /(?:(?:test[ \t]+)?(?:files?|suites?)|测试文件|测试套件)/iu;
const FILE_SUMMARY_START_RE =
  /^(?:(?:\[[^\]\r\n]{1,32}\][ \t]*)*(?:(?:vitest|jest|pytest|mocha|runner|ci|测试结果|测试摘要)[ \t]*[:：][ \t]*)?)(?:[-*•✓✔×✗❯][ \t]*)?(?:(?:(?:test[ \t]+)?(?:files?|suites?)|测试文件|测试套件)(?=[ \t]*[:：=\d])|\d+[ \t]*(?:(?:个|条|项)?[ \t]*(?:测试文件|测试套件)|(?:test[ \t]+)?(?:files?|suites?))\b)/iu;
const CASE_LEVEL_SUBJECT_RE =
  /\b(?:tests?|specs?|cases?|assertions?)\b(?![ \t]+(?:files?|suites?)\b)|(?:单元测试|集成测试|回归测试|端到端测试|验收测试|测试用例|单测|用例|类型检查|typecheck)|测试(?!文件|套件)/iu;

function stripParentheticalFileSummaries(text: string): string {
  return text.replace(/([（(])([^()（）\r\n]+)([)）])/gu, (full, open: string, inner: string, close: string) => {
    if (!FILE_SUMMARY_SUBITEM_RE.test(inner)) return full;
    const kept = inner.split(/[，,；;|/]+/u).map((s) => s.trim()).filter((s) => s && !FILE_SUMMARY_SUBITEM_RE.test(s));
    return kept.length ? `${open}${kept.join("，")}${close}` : " ";
  });
}

/**
 * Strips only file/suite sub-items inside parentheses (preserving case-level evidence like
 * `（12 个用例通过，1 个测试文件）`) and standalone file/suite summary segments (including `[vitest] ...`).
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
        if (inline && inline.index > 0) {
          inFile = false;
          kept.push(p.slice(inline.index).trim());
        } else {
          inFile = true;
        }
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
