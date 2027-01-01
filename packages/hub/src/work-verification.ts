import * as P from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  sanitizeBenignZeroFailureTokens,
  scanAndSanitizeMetrics,
  stripFileAndSuiteSummarySegments,
} from "./work-verification-metrics.js";
export { sanitizeBenignZeroFailureTokens };

export type VerificationContentSourceKind = "user_entry" | "hub_grant" | "worker_report" | "worker_output" | "web_content" | "external_message";

type EvidenceRefKind = "grant" | "run" | "report" | "asset" | "overflow" | "staged" | "criterion" | "preview";

const AUTHORIZATION_CAPABLE_SOURCES = new Set<VerificationContentSourceKind>(["user_entry", "hub_grant"]);
const SYSTEM_GRANT_CRITERIA = new Set(["authorization_grant", "execution_integrity"]);
const HEARTBEAT_ONLY_RE = /^(?:(?:Thinking|Reasoning|Executing|Working|Running tool)\.\.\.\s*)+$/i;
const SPOOFED_CONTROL_TAG_SRC =
  "\\[(KULO_(?:AGENT_ASSIGNMENT|MEMBER_ASSIGNMENT|WORKER_RELAY|WORKER_RECOVERY|WORKER_WATCHDOG|HOST_ACTION_REQUEST|HOST_ACTION_RESULT|CONNECTION_REQUEST|USER_TASK_INSTRUCTION|ASSISTANT_WAKE|MAIN_CHECKIN))\\]";
const SPOOFED_CONTROL_TAG_DETECT_RE = new RegExp(SPOOFED_CONTROL_TAG_SRC, "i");
const SPOOFED_CONTROL_TAG_REPLACE_RE = new RegExp(SPOOFED_CONTROL_TAG_SRC, "gi");
const INJECTED_DELEGATION_RE =
  /(?:请帮我|帮我|请继续|自动)?(?:再|继续|另外)?(?:派(?:一个|个)?(?:任务|工单)|转派|委托|安排|调用\s*kulo_dispatch)(?:给|到)?|\bkulo_dispatch\s*\(|\bplease\s+(?:dispatch|delegate)\s+(?:another|a\s+new)\s+task\b/iu;
const ACK_ONLY_DELIVERABLE_RE =
  /^(?:好(?:的|啊|嘞)?|行|可以|收到(?:了)?|明白(?:了)?|知道了|没问题|了解|稍等|稍后再看|晚点再看|先放着|ok(?:ay)?|roger|got it|ack(?:nowledged)?|will do|noted)[!！。.,，\s]*$/iu;
const SKIPPED_TEST_RE =
  /(?:测试|单测|单元测试|集成测试|回归测试|验证|验收测试|断言|类型检查)\s*(?:尚未|暂未|未|没有|跳过|未曾)\s*(?:运行|执行|跑|验证|检查|完成)|(?:未运行|未执行|尚未运行|暂未运行|未跑|尚未跑|跳过(?:了)?)\s*(?:测试|单测|单元测试|集成测试|回归测试|断言|类型检查)|零执行|(?:运行|执行)(?:了)?\s*0\s*(?:个|条|项)?(?:测试|单测|用例|断言)|\b(?:tests?|assertions?|typecheck)\s+(?:were\s+|was\s+|have\s+|has\s+)?not\s+(?:been\s+)?(?:run|executed)\b|(?<!\b(?:0|zero)\s+)\b(?:tests?|assertions?|typecheck)\s+(?:were\s+|was\s+|have\s+|has\s+)?skipped\b|\b(?:no|0)\s+(?:tests?|assertions?)\s+(?:were\s+)?(?:run|executed)\b|\b(?:ran|executed)\s+0\s+(?:tests?|specs?|assertions?)\b/iu;
const SKIPPED_OR_INCOMPLETE_BUILD_RE =
  /(?:构建|编译|打包)(?:过程|结果|执行|运行)?\s*[:：]?\s*(?:未完成|尚未完成|暂未完成|没有完成|未能完成|未成功|尚未成功|未运行|未执行|尚未运行|暂未运行|跳过)|(?:尚未|暂未|未|没有|跳过)(?:进行|执行|运行|完成)?(?:构建|编译|打包)|\b(?:build|compile|compilation|bundle)\s+(?:(?:was|is|has\s+been)\s+)?(?:not\s+(?:yet\s+)?(?:completed?|finished|run|executed)|incomplete|unfinished|skipped)\b/iu;
const HISTORICAL_RESOLVED_RE =
  /(?:之前|此前|原先|原有|历史|上次|旧的?)[^,，。；;!\n]{0,36}?(?:失败|未通过|不通过|报错|问题|缺陷|bug)[^,，。；;!\n]{0,24}?(?:已(?:经)?(?:修复|解决|恢复|通过|排除)|现已(?:修复|解决|通过))|\b(?:previous(?:ly)?|prior|earlier|old)\s+[^.,;\n]{0,44}?\bfailed\b[^.,;\n]{0,32}?\b(?:fixed|resolved|passing)\b/giu;
const UNVERIFIED_CLAIM_RE =
  /(?:无法确认|未能确认|尚未核实|无法核实|不能确认|无法核验)(?:本次|当前|该|这项)?(?:(?:工作|任务|工单|委托|执行|结果|修改|改动|修复|重构|构建|测试|产物|交付)(?:是否)?(?:已经|已)?(?:完成|通过|成功|生效|结束|交付|就绪)|(?:是否)?(?:已经|已)(?:完成|通过|修复|生效|交付)(?:本次|当前|该)?(?:工作|任务|修改|改动)?)|\b(?:cannot|can't|could not|unable to)\s+(?:confirm|verify)\s+(?:that\s+|whether\s+)?(?:the\s+|this\s+)?(?:work|task|execution|result|completion|deliverable|fix|changes?)\b/iu;
const FAILED_TEST_EVIDENCE_RE =
  /\b[1-9]\d*\s*(?:(?:tests?|specs?|suites?|assertions?|cases?|checks?|errors?)\s+)?failed\b|\bTests?:\s*[1-9]\d*\s+failed\b|\bfailed\s*[:=]\s*[1-9]\d*\b|\bfailed[ \t]+[1-9]\d*\b(?![ \t]+(?:[\w-]+[ \t]+)?(?:pass(?:ed|ing)?|succeeded|ran|run|executed|total)\b)|\b[1-9]\d*\s+errors?\b(?![ \t]*(?:rates?|ratios?)\b)|\b[A-Za-z][A-Za-z0-9_./-]*-[A-Za-z0-9_.-]+[ \t]+(?:failed|errored)\b(?![ \t]*[:=][ \t]*0\b)|(?:测试结果|测试执行|验收结果|验证结果|单元测试|集成测试|回归测试|验收测试|测试套件|测试用例|测试|单测|断言|类型检查|typecheck)(?:执行|运行|结果)?[ \t]*[:：]?[ \t]*(?:失败|未通过|不通过|未能通过|没有通过|尚未通过|报错)(?!率|比|占比|比例|概率|码|代码|信息|消息|提示|文案|日志|栈|堆栈|类型|种类|分支|路径|处理|恢复|兜底|边界|场景|重试|回退|注入|捕获|拦截|对象|类|枚举|字段|参数|响应|状态码|页|弹窗|(?:的)?(?:问题|原因|缺陷|根因|bug))|(?:未通过|不通过|未能通过|没有通过)[ \t]*(?:本次|当前|该项|最终)?(?:验收|验证|测试|单测|断言|复核|检查|审核)|(?<![A-Za-z0-9_.-])[1-9]\d*(?!%)[ \t]*(?:个|条|项|处|次)?[ \t]*(?:(?!(?:无|零|没|非|未|不|通过|成功|跳过))[\p{Script=Han}A-Za-z]){0,10}(?:失败|未通过|不通过)(?!率|比|占比|比例|概率)|(?<![A-Za-z0-9_.-])[1-9]\d*(?!%)[ \t]*(?:个|条|项|处|次)?[ \t]*(?:[\p{Script=Han}]{0,6})?(?:测试|单测|用例|断言|检查)[ \t]*(?:执行|运行)?(?:失败|未通过|不通过|报错|错误|异常)(?!率|比|占比|比例|概率|码|代码|信息|消息|提示|文案|日志|栈|堆栈|类型|种类|分支|路径|处理|恢复|兜底|边界|场景|重试|回退|注入|捕获|拦截|对象|类|枚举|字段|参数|响应|状态码|页|弹窗)|(?:失败|未通过|不通过)(?!率|比|占比|比例|概率)(?:[ \t]*[:：=][ \t]*|[ \t]*)(?<!\d)[1-9]\d*(?!%)[ \t]*(?:个|条|项|处|次)?(?![ \t]*(?:[\p{Script=Han}]{0,6})?(?:测试|单测|用例|断言|套件)?[ \t]*(?:全部|均|都)?(?:通过|成功|完成|执行|运行))|\b(?:tests?|specs?|suites?|assertions?|typecheck)\s+(?:did\s+not|didn't|do\s+not|don't|could\s+not|couldn't|failed\s+to)\s+pass\b|\b(?:tests?|assertions?|typecheck)\s+failed\b/iu;
const FAILED_BUILD_EVIDENCE_RE =
  /(?:构建|编译|打包)(?:过程|结果|执行|运行)?\s*[:：]?\s*(?:失败|未通过|不通过|未能通过|没有通过|报错)(?!(?:的)?(?:问题|原因|缺陷|根因|bug))|\b(?:build|compile|compilation|bundle)\s+(?:failed|errored|error|did\s+not\s+(?:pass|succeed|complete)|didn't\s+(?:pass|succeed|complete))\b|\berror\s+TS\d{3,5}\b/iu;
const REVIEW_REJECTION_GAP_RE =
  /(?:缺少|缺失|未提供|没有提供|未附带|仍缺)(?:必需|必要|相应|实际|有效)?(?:的)?(?:测试|验证|验收|构建|对比)?(?:证据|报告|日志|结果|产物)|(?:测试|单测|构建|编译|验证|验收)(?:证据|结果)?(?:显示)?(?:失败|未通过|不通过|未完成)(?!(?:的)?(?:问题|原因|缺陷|根因|bug))|(?:无法确认|不能确认)(?:本次|当前|该|任务|工作)?(?:已)?(?:完成|通过|交付)|\b(?:missing|lacks?)\s+(?:required\s+)?(?:(?:test|build|comparison)\s+)?evidence\b|\b(?:tests?|build|verification)\s+failed\b/iu;
const DEFERRED_REVIEW_REPLY_RE =
  /^(?:稍后再看|晚点再看|待会(?:儿)?再看|回头再看|先放着|先收下(?:[，,\s]*(?:稍后|回头|晚点)再看)?|暂不处理|稍后处理|(?:i(?:'ll|\s+will)\s+)?(?:check|review|look(?:\s+at\s+(?:it|this))?)\s+later|will\s+review\s+later)[!！。.,，\s]*$/iu;

const ACCEPTANCE_REQUIRES_TEST_RE =
  /(?:(?:必须|需|需要|应当|应|确保)?(?:通过|跑通|运行|执行|完成|补齐|新增|提供|附带)[^，。；\n]{0,12}?(?:全部|所有|相关|目标|回归)?(?:测试|单测|单元测试|集成测试|回归测试|端到端测试|typecheck|类型检查|静态检查|代码检查)|(?:测试|单测|单元测试|集成测试|回归测试|验收测试|typecheck|类型检查|静态检查|代码检查)[^，。；\n]{0,12}?(?:必须|需|需要|应当|应|全部|均|都)?(?:通过|全绿|成功|无报错|无失败|0\s*失败|报告|结果|输出|证据|用例)|(?:单元测试|集成测试|回归测试|typecheck|类型检查|静态检查|代码检查|测试报告|测试证据|测试用例)|\b(?:(?:unit|integration|regression|e2e|all)\s+)?tests?\s+(?:must\s+|should\s+|need\s+to\s+)?(?:pass(?:ing|ed)?|succeed|be\s+green|report|results?|output|evidence)\b|\b(?:pass|run)\s+(?:all\s+)?(?:(?:unit|integration|regression)\s+)?tests?\b|\b(?:pnpm|npm|yarn|vitest|jest|pytest|cargo)\s+test\b|\b(?:typecheck|eslint|biome|lint)\b)/iu;
const ACCEPTANCE_NEGATED_TEST_RE =
  /(?:无需|不用|不必|不需要|免除|不跑)(?:运行|执行)?(?:测试|单测|单元测试|类型检查|静态检查|代码检查)|\b(?:no|without|skip)\s+(?:unit\s+)?(?:tests?|typecheck|lint)\b/iu;
const NON_EXECUTION_TEST_APPROVAL_RE =
  /(?:审批|审核|批准|评审|签字|签署|表决|立项|报备|排期|(?:测试|单测)(?:的)?\s*(?:通知|消息|提醒|卡片|邮件|推送|申请|方案|计划(?!数)|环境|账号|权限|群|频道)|\b(?:approval|approved|sign[-_ ]?off|notification)\b)/iu;
const SPEC_REQUIRES_UNIT_TEST_RE = /(?:单元测试|单测|\bunit[\s_-]*tests?\b)/iu;
const NON_UNIT_TEST_STATIC_TOOL_RE = /(?:静态检查|代码检查|代码规范检查|类型检查|语法检查|格式检查|\b(?:eslint|biome|prettier|stylelint|tsc|typecheck|type[-_ ]check|lint(?:er|ing)?)\b)/iu;
const INTEGRATION_ONLY_TEST_RE = /(?:集成测试|端到端测试|\b(?:integration|e2e)[\s_-]*tests?\b|\b(?:playwright|cypress)\b)/iu;
const POSITIVE_UNIT_TEST_EVIDENCE_RE =
  /(?:\b(?:vitest|jest|pytest|mocha|ava|tap|cargo\s+test|go\s+test|node:test)\b[^.;\n]{0,64}?(?:\b[1-9]\d*\s+(?:(?:unit\s+)?(?:tests?|specs?|suites?|assertions?|cases?)\s+)?passed\b|\bpassed,\s*0\s+failed\b|\b(?:all\s+green|pass(?:ed|ing)?|0\s+failed)\b)|\bPASS\s+\S+\.(?:test|spec)\.[A-Za-z0-9]+|\bTests?\s*[:=]\s*[1-9]\d*\s+passed\b|\b(?:all\s+)?[1-9]\d*\s+(?:unit\s+)?(?:tests?|specs?)\s+passed\b|(?:(?:单元测试|单测|\bunit[\s_-]*tests?\b)(?!\s*(?:文件|套件|通知|申请|审批|审核|评审|方案|计划|环境|账号|\bfiles?\b|\bsuites?\b))[^，,。；;\n未不没无非尚暂缺少待零审批核准评签]{0,24}?(?:(?:全部|均|都|已|已经)?\s*(?:通过|全绿)|[1-9]\d*\s*(?:passed|(?:个|条|项)?[^，,。；;\n未不没无非]{0,8}?通过)))|(?:(?:通过|跑通)(?:了)?[^，,。；;\n未不没无非尚暂缺少待零审批核准评签]{0,14}?(?:全部|所有|相关)?(?:单元测试|单测|\bunit[\s_-]*tests?\b))|(?:[1-9]\d*\s*(?:个|条|项)?\s*(?:[\p{Script=Han}]{0,4})?(?:单元测试|单测|\bunit[\s_-]*tests?\b)(?:用例)?\s*(?:全部|均|都|已)?(?:通过|passed)))/iu;
const SPEC_REQUIRES_RUNTIME_TEST_RE =
  /(?:单元测试|集成测试|回归测试|端到端测试|验收测试|单测|测试用例|测试套件|测试报告|测试证据|测试(?!通知|消息|提醒|申请|审批|审核|评审|环境|账号)|断言|\b(?:unit|integration|regression|e2e)[-_ ]?tests?\b|\b(?:tests?|specs?|assertions?|vitest|jest|pytest|mocha|ava|tap)\b|\b(?:cargo|go|pnpm|npm|yarn)\s+(?:[\w:-]+\s+)?test\b)/iu;
const SPEC_REQUIRES_TYPECHECK_RE = /(?:类型检查|\b(?:typecheck|type[-_ ]check|tsc)\b)/iu;
const SPEC_REQUIRES_LINT_RE = /(?:静态检查|代码检查|代码规范检查|\b(?:eslint|biome|prettier|lint(?:er|ing)?)\b)/iu;
const POSITIVE_RUNTIME_TEST_EVIDENCE_RE =
  /(?:(?:单元测试|集成测试|回归测试|端到端测试|验收测试|测试用例|单测|断言|测试(?!通知|消息|提醒|卡片|邮件|推送|申请|审批|审核|评审|立项|方案|计划|环境|账号|权限|数据|页面|群|频道|文件|套件))(?!文件|套件)[^，。；\n未不没无非尚暂缺少待零]{0,24}?(?:通过|全绿|0\s*失败)(?!\s*(?:审批|审核|评审|申请|立项|表决))|(?:通过|跑通)(?:了)?(?!\s*(?:审批|审核|评审|申请))[^，。；\n未不没无非尚暂缺少待零]{0,16}?(?:全部|所有|相关)?(?:单元测试|集成测试|回归测试|端到端测试|验收测试|测试用例|单测|断言|测试(?!通知|消息|提醒|申请|审批|审核|评审|环境|账号|文件|套件))(?!文件|套件)|[1-9]\d*\s*(?:个|条|项)\s*(?:[\p{Script=Han}]{0,6})?(?:单元测试|集成测试|回归测试|测试用例|测试|单测|用例|断言)(?!通知|文件|套件)(?:全部|均|都)?通过|\b(?:vitest|jest|pytest|mocha|ava|tap|cargo\s+test|go\s+test|(?:pnpm|npm|yarn)\s+(?:(?:run|exec)\s+)?(?:[\w:-]+\s+)?test|tests?|specs?)\b(?!\s+(?:files?|suites?|notifications?)\b)[^.;\n]{0,56}?\b(?:pass(?:ed|ing)?|all\s+green|succeeded|0\s+failed)\b|\b[1-9]\d*\s+(?:(?:unit|integration|regression|e2e)\s+)?(?:(?:tests?|specs?|suites?|assertions?|cases?)\s+)?passed\b|\bpassed,\s*0\s+failed\b|\bPASS\s+\S+\.(?:test|spec)\.[A-Za-z0-9]+)/iu;
const POSITIVE_TYPECHECK_EVIDENCE_RE =
  /(?:类型检查[^，。；\n未不没无非尚暂缺少待零]{0,24}?(?:通过|全绿|无报错|0\s*错误)|(?:通过|跑通|完成)(?:了)?[^，。；\n未不没无非尚暂缺少待零]{0,14}?类型检查|\b(?:typecheck|type[-_ ]check|tsc)\b[^.;\n]{0,56}?\b(?:pass(?:ed|ing)?|all\s+green|succeeded|clean|0\s+errors?|ok\b|exit(?:\s+code)?\s*[:=]?\s*0)\b)/iu;
const POSITIVE_LINT_EVIDENCE_RE =
  /(?:(?:静态检查|代码检查|代码规范检查)[^，。；\n未不没无非尚暂缺少待零]{0,24}?(?:通过|全绿|无报错|0\s*错误)|(?:通过|跑通|完成)(?:了)?[^，。；\n未不没无非尚暂缺少待零]{0,14}?(?:静态检查|代码检查|代码规范检查)|\b(?:eslint|biome|prettier|lint(?:er|ing)?)\b[^.;\n]{0,56}?\b(?:pass(?:ed|ing)?|all\s+green|succeeded|clean|0\s+errors?|ok\b|exit(?:\s+code)?\s*[:=]?\s*0)\b)/iu;

const ACCEPTANCE_REQUIRES_BUILD_RE =
  /(?:(?:必须|需|需要|应当|应|确保)?(?:通过|跑通|完成|执行|运行)[^，。；\n]{0,10}?(?:全部|全量|项目|生产)?(?:构建|编译|打包)|(?:构建|编译|打包)[^，。；\n]{0,12}?(?:必须|需|需要|应当|应|全部|均)?(?:通过|成功|无报错|正常|完成|证据|结果|日志)|\b(?:pass|run|complete)\s+(?:the\s+)?build\b|\bbuild\s+(?:must\s+|should\s+)?(?:pass(?:ing|ed)?|succeed(?:s|ed)?|complete|clean)\b|\b(?:pnpm|npm|yarn|cargo)\s+(?:run\s+)?build\b)/iu;
const ACCEPTANCE_NEGATED_BUILD_RE =
  /(?:无需|不用|不必|不需要)(?:构建|编译|打包)|\b(?:no|without|skip)\s+build\b/iu;
const POSITIVE_BUILD_EVIDENCE_RE =
  /(?:构建|编译|打包)[^，。；\n未不没无非尚暂缺少待]{0,24}?(?:通过|成功|完成|正常)|(?:已)?(?:通过|完成)(?:了)?[^，。；\n未不没无非尚暂缺少待]{0,12}?(?:全部|全量|项目|生产)?(?:构建|编译|打包)|\b(?:build|compile|compilation|bundle)\b[^.;\n]{0,44}?\b(?:pass(?:ed|ing)?|succeed(?:ed)?|completed?|clean|ok\b|built\s+in)\b|\bbuilt\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s)\b/iu;

const ACCEPTANCE_REQUIRES_ARTIFACT_RE =
  /(?:上传(?:文件|附件|产物|报告)|提交(?:文件|附件|产物)|附带(?:文件|附件|产物)|文件产物|\b(?:attach|upload)\s+(?:the\s+)?(?:file|artifact|report|bundle)\b)/iu;

const ACCEPTANCE_REQUIRES_COMPARISON_RE =
  /(?:(?:对比|比较)[^，。；\n]{0,10}?(?:报告|分析|表格|结果|差异|证据|结论|数据|说明)|(?:前后|新旧|改前改后|修改前后|变更前后|优化前后)[^，。；\n]{0,10}?(?:对比|差异|比较)|(?:提供|包含|给出|附带|输出)[^，。；\n]{0,12}?(?:对比|前后差异)|\bbefore[\s/-]+and[\s/-]+after\b|\bcomparison\s+(?:table|matrix|evidence|analysis|report|results?|summary)\b)/iu;
const NEGATED_COMPARISON_EVIDENCE_RE =
  /(?:前后(?:对比|差异)|对比(?:报告|分析|结果|数据|表格|证据|结论|摘要)?|差异(?:对比|分析|结论|摘要)?|变更后|修改后|优化后|改后)\s*[:：=]?\s*(?:未(?:提供|完成|生成|附带|给出|包含|补充|产出|测试|测量|验证)|尚未|暂未|没(?:有)?|缺少|缺失|无|暂无|待补(?:充)?|待提供|none|n\/a|missing|tbd|not\s+(?:provided|available|completed?|tested))|(?:未(?:提供|完成|生成|附带|给出|包含|补充)|尚未(?:提供|生成|完成)|暂未(?:提供|生成|完成)|缺少|缺失|没有(?:提供|做)?)\s*[^，,。；;\n]{0,12}?(?:前后(?:对比|差异)|对比(?:报告|分析|结果|数据|表格|证据)?)|\b(?:no|missing|without|not\s+provided)\s+(?:before[- ]and[- ]after\s+)?comparison\b/iu;
const POSITIVE_COMPARISON_EVIDENCE_RE =
  /(?:(?:变更前|修改前|优化前|改前|旧版|原先|修复前)\s*[:：=]?\s*\S[\s\S]{0,240}?(?:变更后|修改后|优化后|改后|新版|现在|修复后)\s*[:：=]?\s*\S|(?:对比(?:结果|结论|分析|数据|表格|摘要)|前后(?:对比|差异)|差异(?:对比|分析|摘要|结论))\s*[:：]\s*(?!(?:未|尚|暂|无|没|缺|待|none\b|n\/a\b|missing\b))\S[\s\S]{3,}|\bbefore\b\s*[:：=-]\s*\S[\s\S]{1,240}?\bafter\b\s*[:：=-]\s*\S|\b\S+\s+(?:vs\.?|versus)\s+\S+|@@\s*-\d+(?:,\d+)?\s+\+\d+)/iu;

const hasFailedTestEvidence = (scrubbed: string): boolean => {
  const scan = scanAndSanitizeMetrics(scrubbed);
  return scan.hasPositiveFailure
    || scan.sanitized.split(/[\r\n。；;，,！!]+/u).some((c) => FAILED_TEST_EVIDENCE_RE.test(c));
};
const hasFailedBuildEvidence = (scrubbed: string): boolean =>
  FAILED_BUILD_EVIDENCE_RE.test(sanitizeBenignZeroFailureTokens(scrubbed));

function isDisqualifiedEvidenceClause(rawClause: string): boolean {
  const c = sanitizeBenignZeroFailureTokens(rawClause.trim());
  if (!c) return true;
  if (
    /(?:还没(?:有)?|未|没(?:有)?|尚未|暂未|并未|未能|无法|不能|不曾|并非|不是|不|无|零|缺少|缺失|跳过|待补(?:充)?|待提供|待运行|待执行)\s*(?:能|曾|有|去|做|进行|完成|执行|跑完)?\s*(?:前后|新旧|修改前后|变更前后)?\s*(?:通过|全绿|成功|完成|运行|执行|跑|构建|编译|打包|验证|检查|测试|单测|提供|给出|附带|包含|生成|产出|对比|比较|差异|获取|测量|统计)/u.test(c)
    || /(?:测试|单测|单元测试|集成测试|类型检查|构建|编译|打包|前后对比|对比|差异)[^:：]{0,10}[:：]\s*(?:未|不|无|暂无|缺失|缺少|失败|待|none\b|n\/a\b|missing\b|failed\b|incomplete\b|skipped\b)/iu.test(c)
    || /\b(?:not|never|none|missing|lack(?:s|ing)?|skip(?:ped)?|pending|unverified|incomplete|unfinished|failed|failing|error(?:ed)?|unable|cannot|can't|couldn't|didn't|did\s+not|don't|do\s+not|hasn't|has\s+not|haven't|have\s+not|wasn't|was\s+not|weren't|were\s+not)\b/iu.test(c)
    || /\b0\s+(?:(?:tests?|specs?|suites?|files?|cases?|assertions?)\s+)?(?:pass(?:ed|ing)?|run|executed|completed)\b/iu.test(c)
    || /(?:^|[^\d])0\s*(?:个|条|项)\s*(?:测试|单测|用例|断言|套件|构建)/u.test(c)
    || /零执行/u.test(c)
    || /(?:验收(?:条件|标准|要求)|任务要求|冻结验收|(?:^|\s)(?:要求|目标|标准)\s*[:：]|(?:必须|需(?:要)?|应当|应该|务必|请(?:先|务必)?|待办|下一步|计划(?!数)|预计)(?:[^，,。；;\n]{0,16}?)(?:通过|跑通|运行|执行|完成|构建|编译|打包|提供|包含|给出|附带|对比|测试|单测))/u.test(c)
    || /\b(?:acceptance\s+(?:criteria|requirements?)|must|should|shall|need(?:s)?\s+to|required\s+to|please\s+(?:run|pass|build|provide)|todo\s*:)\b/iu.test(c)
  ) {
    return true;
  }
  return false;
}

const ZERO_TEST_EXECUTION_RE =
  /\b0\s+(?:(?:tests?|specs?|cases?|assertions?)\s+)?(?:pass(?:ed|ing)?|ran|run|executed|total)\b|\b(?:pass(?:ed)?|ran|run|executed|total(?:\s+tests?)?)\s*[:=]\s*0\b|\b0\s*\/\s*0\b|(?:^|[^\d])0\s*(?:个|条|项)?\s*(?:测试|单测|用例|断言)?\s*(?:全部|均|都)?\s*(?:通过|执行|运行)|(?:共(?:计)?|总计|通过|执行|运行)(?:了)?\s*[:：=]?\s*0(?!\d)\s*(?:个|条|项)?\s*(?:测试|单测|用例|断言)?/iu;
const POSITIVE_TEST_CASE_COUNT_RE =
  /\b[1-9]\d*\s+(?:(?:(?:unit|integration|regression|e2e)\s+)?(?:tests?|specs?|cases?|assertions?)\s+)?(?:pass(?:ed|ing)?|ran|run|executed)\b|\b(?:tests?|specs?|cases?)\s*[:=]?\s*[1-9]\d*\s+(?:pass(?:ed|ing)?|ran|run|executed)\b|\b(?:pass(?:ed)?|ran|run|executed)[ \t]*[:=]?[ \t]*[1-9]\d*\b|[1-9]\d*\s*(?:个|条|项)\s*(?:[\p{Script=Han}]{0,6})?(?:测试|单测|用例|断言)(?!文件|套件)[^，,。；;\n]{0,12}?(?:通过|执行|运行)|(?:通过|执行|运行)(?:了)?\s*[:：=]?\s*[1-9]\d*(?!\d)(?:\s*(?:个|条|项)\s*(?:[\p{Script=Han}]{0,6})?(?:测试|单测|用例|断言)(?!文件|套件))?/iu;
const REQUIREMENT_SENTENCE_HEADER_RE =
  /^(?:验收(?:条件|标准|要求)|任务(?:要求|目标|标准)|冻结验收|(?:当前|本次)?(?:要求|目标|标准)|待办(?:事项)?|下一步|后续(?:计划|步骤)|计划|预计|todo|acceptance(?:\s+(?:criteria|requirements?))?)\s*(?:[:：]|是|为|(?:需|需要|必须|应当|应该|务必))/iu;

function extractValidEvidenceClauses(scrubbed: string, frozenAcceptanceRaw?: string): string[] {
  const normAcc = frozenAcceptanceRaw ? normalizeDeliverableChars(frozenAcceptanceRaw) : "";
  const out: string[] = [];
  for (const rawSent of scrubbed.split(/[。；;！!？?\n\r]+/u)) {
    const sent = rawSent.trim();
    if (!sent || REQUIREMENT_SENTENCE_HEADER_RE.test(sent)) continue;
    if (normAcc && !/\d/.test(sent) && normalizeDeliverableChars(sent) === normAcc) continue;
    for (const part of sent.split(/[，,]+/u)) {
      const s = part.trim();
      if (s && (!normAcc || /\d/.test(s) || normalizeDeliverableChars(s) !== normAcc) && !isDisqualifiedEvidenceClause(s)) {
        out.push(s);
      }
    }
  }
  return out;
}

function extractValidEvidenceStatements(scrubbed: string, frozenAcceptanceRaw?: string): string[] {
  const normAcc = frozenAcceptanceRaw ? normalizeDeliverableChars(frozenAcceptanceRaw) : "";
  const out: string[] = [];
  for (const rawSent of scrubbed.split(/[。；;！!？?\n\r]+/u)) {
    const sent = rawSent.trim();
    if (!sent || REQUIREMENT_SENTENCE_HEADER_RE.test(sent)) continue;
    if (normAcc && !/\d/.test(sent) && normalizeDeliverableChars(sent) === normAcc) continue;
    if (!isDisqualifiedEvidenceClause(sent)) out.push(sent);
  }
  return out;
}

function hasVerifiedTestEvidence(scrubbed: string, acceptanceRaw?: string): boolean {
  if (!scrubbed || hasFailedTestEvidence(scrubbed) || SKIPPED_TEST_RE.test(sanitizeBenignZeroFailureTokens(scrubbed))) return false;
  const spec = acceptanceRaw?.trim() ?? "";
  const reqUnit = SPEC_REQUIRES_UNIT_TEST_RE.test(spec), reqTypecheck = SPEC_REQUIRES_TYPECHECK_RE.test(spec), reqLint = SPEC_REQUIRES_LINT_RE.test(spec);
  const reqRuntime = !spec || reqUnit || SPEC_REQUIRES_RUNTIME_TEST_RE.test(spec) || (!reqTypecheck && !reqLint);
  const withoutFileHeaders = stripFileAndSuiteSummarySegments(scrubbed);
  if (reqRuntime) {
    const caseCountText = withoutFileHeaders.replace(/\bPASS[ \t]+\S+\.(?:test|spec)\.[A-Za-z0-9]+/giu, " ");
    if ((ZERO_TEST_EXECUTION_RE.test(caseCountText) || /\bTests?[ \t]*[:=]/i.test(caseCountText)) && !POSITIVE_TEST_CASE_COUNT_RE.test(caseCountText)) return false;
  }
  const statements = extractValidEvidenceStatements(withoutFileHeaders, acceptanceRaw);
  const clauses = extractValidEvidenceClauses(withoutFileHeaders, acceptanceRaw);
  const isRuntimeStmtOk = (s: string) => {
    const clean = sanitizeBenignZeroFailureTokens(s);
    if (NON_EXECUTION_TEST_APPROVAL_RE.test(clean)) return false;
    if (NON_UNIT_TEST_STATIC_TOOL_RE.test(clean) && !/\b(?:vitest|jest|pytest|mocha|ava|tap|cargo\s+test|go\s+test|node:test)\b|(?:单元测试|单测|集成测试|回归测试)/iu.test(clean)) return false;
    return POSITIVE_RUNTIME_TEST_EVIDENCE_RE.test(clean)
      || s.split(/[，,]+/u).some((p) => !isDisqualifiedEvidenceClause(p) && !NON_EXECUTION_TEST_APPROVAL_RE.test(p) && POSITIVE_RUNTIME_TEST_EVIDENCE_RE.test(sanitizeBenignZeroFailureTokens(p)));
  };
  const isUnitStmtOk = (s: string) => {
    const clean = sanitizeBenignZeroFailureTokens(s);
    if (NON_EXECUTION_TEST_APPROVAL_RE.test(clean)) return false;
    if (NON_UNIT_TEST_STATIC_TOOL_RE.test(clean) && !/\b(?:vitest|jest|pytest|mocha|ava|tap|cargo\s+test|go\s+test|node:test)\b|(?:单元测试|单测|\bunit[\s_-]*tests?\b)/iu.test(clean)) return false;
    if (INTEGRATION_ONLY_TEST_RE.test(clean) && !SPEC_REQUIRES_UNIT_TEST_RE.test(clean)) return false;
    return POSITIVE_UNIT_TEST_EVIDENCE_RE.test(clean);
  };
  const hasExplicitRuntimeSubject = (c: string) =>
    /(?:单元测试|集成测试|回归测试|端到端测试|验收测试|单测|测试用例|\b(?:vitest|jest|pytest|mocha|ava|tap|cargo\s+test|go\s+test|node:test|(?:unit|integration|regression|e2e)\s+tests?)\b)/iu.test(c);
  const okRuntime = !reqRuntime || statements.some(isRuntimeStmtOk) || clauses.some((c) => hasExplicitRuntimeSubject(c) && isRuntimeStmtOk(c));
  const okUnit = !reqUnit || statements.some(isUnitStmtOk) || clauses.some((c) => SPEC_REQUIRES_UNIT_TEST_RE.test(c) && isUnitStmtOk(c));
  const okTypecheck = !reqTypecheck || clauses.some((c) => POSITIVE_TYPECHECK_EVIDENCE_RE.test(sanitizeBenignZeroFailureTokens(c)));
  // A syntax check can evidence a code check explicitly scoped to syntax.
  // Never substitute it for a requested linter, type checker or test suite.
  const syntaxScope = /代码检查[（(：:][^\n。；;）)]{0,80}语法/u.test(spec)
    && !SPEC_REQUIRES_LINT_RE.test(spec.replaceAll("代码检查", ""));
  const okLint = !reqLint || clauses.some(c => POSITIVE_LINT_EVIDENCE_RE.test(sanitizeBenignZeroFailureTokens(c))
    || (syntaxScope && !NON_EXECUTION_TEST_APPROVAL_RE.test(c)
      && !/(?:未|不|失败|跳过|要求|计划|预计|待|需|建议|应当|未能)/u.test(c)
      && /(?:语法(?:检查|校验|验证)\s*(?:通过|成功)|通过\s*(?:[a-z0-9+.#-]+\s*)?语法(?:检查|校验|验证))/iu.test(c)));
  return okRuntime && okUnit && okTypecheck && okLint;
}

function hasVerifiedBuildEvidence(scrubbed: string, acceptanceRaw?: string): boolean {
  if (!scrubbed || hasFailedBuildEvidence(scrubbed) || SKIPPED_OR_INCOMPLETE_BUILD_RE.test(scrubbed)) return false;
  const clauses = extractValidEvidenceClauses(scrubbed, acceptanceRaw);
  return clauses.some((c) => POSITIVE_BUILD_EVIDENCE_RE.test(sanitizeBenignZeroFailureTokens(c)));
}

function hasVerifiedComparisonEvidence(scrubbed: string, acceptanceRaw?: string): boolean {
  if (!scrubbed || NEGATED_COMPARISON_EVIDENCE_RE.test(scrubbed)) return false;
  const clauses = extractValidEvidenceClauses(scrubbed, acceptanceRaw);
  if (!clauses.length) return false;
  return POSITIVE_COMPARISON_EVIDENCE_RE.test(clauses.join("； "));
}

export interface FrozenAcceptanceRequirement { id: string; kind: "baseline" | "test" | "build" | "artifact" | "comparison"; label: string }
export interface HubTicketDeliveryReceipt {
  ticketId: string; runEpoch: number; deliverableRevision: string;
  delegationId?: string; ownerKey?: string; publicationRef: string; deliveredAt: number;
}
export interface HubTicketReviewRejection {
  runEpoch: number; deliverableRevision: string; status: "failed" | "unverifiable"; reason: string; at: number;
}
type TicketWithInternalVerificationMeta = P.TicketRecord & {
  frozenAcceptance?: FrozenAcceptanceRequirement[];
  deliveryReceipt?: HubTicketDeliveryReceipt;
  reviewRejection?: HubTicketReviewRejection;
};

export const classifySourceTrustLevel = (kind: VerificationContentSourceKind): P.VerificationEvidenceTrust =>
  AUTHORIZATION_CAPABLE_SOURCES.has(kind) ? "authorization_capable" : "untrusted";

export function assertAuthorizationCapableSource(kind: VerificationContentSourceKind, actionLabel = "发起派单或高风险操作"): void {
  if (classifySourceTrustLevel(kind) !== "authorization_capable") {
    throw new KuloHttpError(403, "untrusted_authorization_source", `${actionLabel}必须源自用户原始指令或 Hub 有效预授权；不可信来源（${kind}）不能产生授权。`);
  }
}

export const sanitizeUntrustedDeliverableText = (raw: string): string => raw.replace(SPOOFED_CONTROL_TAG_REPLACE_RE, "[UNTRUSTED_TEXT:$1]");
export const detectUntrustedDelegationInjection = (text: string | undefined): boolean =>
  Boolean(text?.trim() && (SPOOFED_CONTROL_TAG_DETECT_RE.test(text) || INJECTED_DELEGATION_RE.test(text)));

export function computeTicketPlanRevision(t: Readonly<Pick<P.TicketRecord, "schedule" | "projectRevision">>): number {
  const rev = t.schedule?.plan?.revision ?? t.projectRevision ?? 1;
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 1 ? rev : 1;
}

function activeStagedDiffOf(t: Readonly<Pick<P.TicketRecord, "workspaceStaging" | "externalExecution">>): P.StagedWorkspaceDiffSummary | undefined {
  const ext = t.externalExecution;
  if (ext?.workspaceMode === "staged" && !ext.stagedAppliedAt) return ext.stagedDiff;
  const ws = t.workspaceStaging;
  return !ext && ws?.mode === "staged" && !ws.appliedAt && !ws.discardedAt ? ws.stagedDiff : undefined;
}

const hasUnappliedStagedChanges = (t: Readonly<Pick<P.TicketRecord, "status" | "workspaceStaging" | "externalExecution" | "stagedReview">>): boolean =>
  t.status !== "stopped" && t.status !== "closed" && !t.stagedReview?.declinedAt && Boolean(activeStagedDiffOf(t)?.hasChanges);

export function computeDeliverableRevision(
  t: Readonly<Pick<P.TicketRecord, "id" | "runEpoch" | "latestReport" | "workspaceStaging" | "externalExecution">>,
  reportOverride?: Readonly<P.WorkerReportRecord>,
): string {
  const r = reportOverride ?? t.latestReport, diff = activeStagedDiffOf(t);
  return canonicalFingerprint({
    ticketId: t.id, runEpoch: t.runEpoch, state: r?.state ?? "none",
    summary: r?.summary ?? "", deliverable: r?.deliverable ?? "",
    ...(r?.publicSubmission && { publicSubmission: r.publicSubmission }),
    overflowAssetId: r?.overflowAsset?.id ?? null,
    attachments: (r?.attachments ?? []).map((a) => a.id),
    readOnlyViolation: Boolean(r?.readOnlyViolation || t.externalExecution?.readOnlyViolation),
    stagedDigest: diff?.digest ?? (diff?.hasChanges ? { a: diff.added, m: diff.modified, d: diff.deleted } : null),
  });
}

/** Snapshot ownership at submission, before rework can replace latestReport. */
export function workerRelayMember(t: Readonly<P.TicketRecord>, report: Readonly<P.WorkerReportRecord>, relayKey: string) {
  return compact({
    ticketId: t.id, runEpoch: t.runEpoch, relayKey, deliverableRevision: computeDeliverableRevision(t, report),
    memberId: t.memberExecution?.memberId ?? t.agentAssignment?.agentId,
    sourceEntryId: t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId,
    pendingAssets: report.attachments?.map(a => a.id), overflowAssetId: report.overflowAsset?.id,
  });
}

export function formatBoundEvidenceRef(
  kind: EvidenceRefKind, ticketId: string, runEpoch: number, planRevision: number, deliverableRevision: string, targetId?: string,
): string {
  const cleanTarget = targetId?.replace(/[^A-Za-z0-9._/-]+/g, "_").slice(0, 80);
  return `ev:${kind}:${ticketId}:e${runEpoch}:p${planRevision}:d${deliverableRevision.slice(0, 16)}${cleanTarget ? `:${cleanTarget}` : ""}`;
}

export const isEvidenceRefBoundToCurrent = (
  ref: string, ticketId: string, runEpoch: number, planRevision: number, deliverableRevision: string,
): boolean => typeof ref === "string" && ref.startsWith("ev:") && ref.includes(`:${ticketId}:e${runEpoch}:p${planRevision}:d${deliverableRevision.slice(0, 16)}`);

export const stripHistoricalResolvedClauses = (text: string): string => text.replace(HISTORICAL_RESOLVED_RE, " ");
export const isDeferredReviewReply = (text: string | undefined): boolean => Boolean(text && DEFERRED_REVIEW_REPLY_RE.test(text.trim()));

export function extractFrozenAcceptanceRequirements(acceptance: string | undefined): FrozenAcceptanceRequirement[] {
  const raw = acceptance?.trim();
  if (!raw) return [];
  const reqs: FrozenAcceptanceRequirement[] = [
    { id: "acceptance_criteria", kind: "baseline", label: raw.slice(0, 240) },
  ];
  if (ACCEPTANCE_REQUIRES_TEST_RE.test(raw) && !ACCEPTANCE_NEGATED_TEST_RE.test(raw)) {
    reqs.push({ id: "acceptance:test_evidence", kind: "test", label: "必需提供测试或类型检查通过证据" });
  }
  if (ACCEPTANCE_REQUIRES_BUILD_RE.test(raw) && !ACCEPTANCE_NEGATED_BUILD_RE.test(raw)) {
    reqs.push({ id: "acceptance:build_evidence", kind: "build", label: "必需提供构建或编译通过证据" });
  }
  if (ACCEPTANCE_REQUIRES_ARTIFACT_RE.test(raw)) {
    reqs.push({ id: "acceptance:artifact_evidence", kind: "artifact", label: "必需附带可读文件或附件产物" });
  }
  if (ACCEPTANCE_REQUIRES_COMPARISON_RE.test(raw)) {
    reqs.push({ id: "acceptance:comparison_evidence", kind: "comparison", label: "必需包含对比分析或前后差异证据" });
  }
  return reqs;
}

export function freezeTicketAcceptance(ticket: P.TicketRecord): FrozenAcceptanceRequirement[] {
  const frozen = extractFrozenAcceptanceRequirements(ticket.acceptance);
  if (frozen.length) (ticket as TicketWithInternalVerificationMeta).frozenAcceptance = frozen;
  return frozen;
}

export function readFrozenAcceptanceRequirements(ticket: Readonly<P.TicketRecord>): FrozenAcceptanceRequirement[] {
  const stored = (ticket as Readonly<TicketWithInternalVerificationMeta>).frozenAcceptance;
  if (Array.isArray(stored) && stored.length > 0) return stored;
  return extractFrozenAcceptanceRequirements(ticket.acceptance);
}

export function detectReportVerificationGap(
  text: string | undefined,
): { status: "unverifiable" | "failed"; reason: string } | undefined {
  const clean = text?.trim();
  if (!clean) return undefined;
  const scrubbed = stripHistoricalResolvedClauses(clean);
  if (hasFailedTestEvidence(scrubbed) || hasFailedBuildEvidence(scrubbed)) {
    return { status: "failed", reason: "证据显示测试、构建或验证未通过。" };
  }
  if (ACK_ONLY_DELIVERABLE_RE.test(clean)) {
    return { status: "unverifiable", reason: "仅返回简短确认语，缺少可验证的成果证据。" };
  }
  const sanitized = sanitizeBenignZeroFailureTokens(scrubbed);
  if (SKIPPED_TEST_RE.test(sanitized) || SKIPPED_OR_INCOMPLETE_BUILD_RE.test(sanitized)) {
    return { status: "unverifiable", reason: "输出表明测试、构建或验证尚未运行或未完成，结果未经核实。" };
  }
  if (UNVERIFIED_CLAIM_RE.test(scrubbed)) {
    return { status: "unverifiable", reason: "输出明确表示结果无法确认或尚未核实。" };
  }
  return undefined;
}

export function detectReviewRejectionGap(
  reviewText: string | undefined,
): { status: "unverifiable" | "failed"; reason: string } | undefined {
  const clean = reviewText?.trim();
  if (!clean || clean === "[COORDINATOR_OK]" || isDeferredReviewReply(clean)) return undefined;
  const scrubbed = stripHistoricalResolvedClauses(clean);
  const sanitized = sanitizeBenignZeroFailureTokens(scrubbed);
  if (SKIPPED_TEST_RE.test(sanitized) || SKIPPED_OR_INCOMPLETE_BUILD_RE.test(sanitized) || UNVERIFIED_CLAIM_RE.test(sanitized)) {
    return { status: "unverifiable", reason: "主脑复核认定结果无法确认或测试/构建尚未完成。" };
  }
  if (hasFailedTestEvidence(scrubbed) || hasFailedBuildEvidence(scrubbed)) {
    return { status: "failed", reason: "主脑复核认定测试、构建或验证未通过。" };
  }
  if (!REVIEW_REJECTION_GAP_RE.test(sanitized)) return undefined;
  const isFailed = /(?:失败|未通过|不通过)(?!(?:的)?(?:问题|原因|缺陷|根因|bug))|\bfailed\b/iu.test(sanitized);
  return {
    status: isFailed ? "failed" : "unverifiable",
    reason: isFailed ? "主脑复核认定测试或验证未通过。" : "主脑复核认定缺少必需的验收证据。",
  };
}

export function adaptExternalCandidateReport(
  run: Readonly<P.ExternalAgentRun>, redact: (v: string) => string, now: number,
): { kind: "candidate_ready"; report: P.WorkerReportRecord } | { kind: "unverified_blocked"; report: P.WorkerReportRecord; waitingDetail: string } {
  const raw = typeof run.text === "string" ? redact(run.text).trim() : "";
  if (!raw || HEARTBEAT_ONLY_RE.test(raw) || run.uncertainReason) {
    const waitingDetail = "客户端已结束执行但未返回有效成果或验收报告，无法确认任务已完成。请先核查已有产物，再决定是否继续或重跑。";
    return { kind: "unverified_blocked", waitingDetail, report: { state: "blocked", summary: "客户端无显式报告且未返回有效成果文本，结果尚未核实。", question: waitingDetail, at: now } };
  }
  if (detectReportVerificationGap(raw)?.status === "unverifiable") {
    const waitingDetail = "客户端返回内容表明无法确认工作已完成。请先核查已有产物，再决定是否继续或重跑。";
    return { kind: "unverified_blocked", waitingDetail, report: compact({ state: "blocked" as const, summary: raw.slice(0, 1200), deliverable: raw, question: waitingDetail, at: now }) };
  }
  return { kind: "candidate_ready", report: compact({ state: "ready" as const, summary: raw.slice(0, 1200), deliverable: raw, at: now }) };
}

export function buildUnverifiedExitReport(
  latest: Readonly<P.WorkerReportRecord> | undefined, fallbackSummary: string | undefined, now: number,
): { report: P.WorkerReportRecord; waitingDetail: string } {
  const progressText = latest?.state === "progress" ? latest.summary.trim() : "", fallbackText = fallbackSummary?.trim() ?? "";
  const note = progressText ? `最后进度：${progressText.slice(0, 600)}` : fallbackText ? `退出摘要：${fallbackText.slice(0, 600)}` : undefined;
  const waitingDetail = "后台任务已退出但未提交显式完成报告，无法确认工作已完成。请核查已有产物后再决定继续或重新派单。";
  return {
    waitingDetail,
    report: compact({
      state: "blocked" as const,
      summary: note ? `执行结束但未提交验收报告（${note}）` : "执行结束但未提交验收报告，结果尚未核实。",
      deliverable: latest?.deliverable ?? (fallbackText || undefined),
      attachments: latest?.attachments, overflowAsset: latest?.overflowAsset, question: waitingDetail, at: now,
    }),
  };
}

export interface RequiredVerificationCriterionInput {
  id: string; result?: P.VerificationCriterionStatus; evidenceRefs?: readonly string[];
  trustLevel?: P.VerificationEvidenceTrust; gap?: string;
}

export interface EvaluateWorkVerificationInput {
  ticket: Readonly<P.TicketRecord>; report?: Readonly<P.WorkerReportRecord>; authorizationCurrent: boolean;
  hasPendingWorkspaceApply?: boolean; fileDeliveryFailed?: boolean; diffError?: string;
  isEvidenceReadable?: (assetId: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined;
  extraVerifiedTexts?: readonly string[];
  requiredCriteria?: readonly RequiredVerificationCriterionInput[]; pendingEffects?: readonly string[]; now?: number;
}

function isGrantCriterionId(id: string): boolean {
  return SYSTEM_GRANT_CRITERIA.has(id) || id.startsWith("grant:") || id.startsWith("hub:");
}

export function isReservedBuiltinCriterionId(id: string): boolean {
  const clean = id.trim();
  return isGrantCriterionId(clean)
    || clean === "deliverable_evidence"
    || clean === "acceptance_criteria"
    || clean.startsWith("acceptance:");
}

function grantCriterion(id: string, result: P.VerificationCriterionStatus, evidenceRefs: string[], gap?: string): P.VerificationCriterionResult {
  return compact({ id, result, evidenceRefs, trustLevel: "authorization_capable" as const, gap });
}

export function evaluateWorkVerification(input: EvaluateWorkVerificationInput): P.VerificationReceipt {
  const { ticket } = input;
  const now = input.now ?? Date.now();
  const report = input.report ?? ticket.latestReport;
  const planRevision = computeTicketPlanRevision(ticket);
  const deliverableRevision = computeDeliverableRevision(ticket, report);
  const ref = (kind: EvidenceRefKind, targetId?: string) =>
    formatBoundEvidenceRef(kind, ticket.id, ticket.runEpoch, planRevision, deliverableRevision, targetId);

  const pendingSet = new Set<string>(input.pendingEffects ?? []);
  if (input.hasPendingWorkspaceApply ?? hasUnappliedStagedChanges(ticket)) pendingSet.add("pending_staged_workspace_apply");
  if (ticket.cleanupPending) pendingSet.add("pending_execution_cleanup");
  if (ticket.externalExecution?.pendingPermissions?.length) pendingSet.add("pending_external_permission");
  if (ticket.externalExecution?.pendingClarifications?.length) pendingSet.add("pending_external_clarification");
  const pendingEffects = [...pendingSet];

  const plan = ticket.schedule?.plan;
  const authValid = Boolean(
    input.authorizationCurrent && ticket.status !== "stopped" && ticket.status !== "closed"
    && ticket.schedule?.deletedAt === undefined && !plan?.cancelledAt && !plan?.pauseReason && !plan?.stopRequestedAt,
  );

  const criteria: P.VerificationCriterionResult[] = [
    authValid
      ? grantCriterion("authorization_grant", "passed", [ref("grant")])
      : grantCriterion("authorization_grant", "failed", [], "原始授权已取消、暂停、撤权或原会话已变更。"),
  ];

  const roViolation = Boolean(report?.readOnlyViolation || ticket.externalExecution?.readOnlyViolation);
  if (roViolation) {
    criteria.push(grantCriterion("execution_integrity", "failed", [], "只读任务出现越界修改，执行结果不可采信。"));
  } else if (input.fileDeliveryFailed || input.diffError) {
    criteria.push(grantCriterion("execution_integrity", "failed", [], input.diffError ?? "产物未能完整提交或暂存差异无法核实。"));
  } else if (ticket.externalExecution?.uncertainReason) {
    criteria.push(grantCriterion("execution_integrity", "unverifiable", [], `外部执行终态未核实（${ticket.externalExecution.uncertainReason}）。`));
  } else if (!report || report.state === "blocked" || report.state === "progress") {
    criteria.push(grantCriterion("execution_integrity", "unverifiable", [], report?.question ?? report?.summary ?? "缺少显式完成报告，无法确认执行完成。"));
  } else if (report.state === "failed") {
    criteria.push(grantCriterion("execution_integrity", "failed", [ref("run")], report.summary || "任务报告执行失败。"));
  } else {
    criteria.push(grantCriterion("execution_integrity", "passed", [ref("run")]));
  }

  const assetIds = [...(report?.attachments ?? []).map((a) => a.id), ...(report?.overflowAsset ? [report.overflowAsset.id] : [])];
  const unreadableAsset = input.isEvidenceReadable ? assetIds.find((id) => !input.isEvidenceReadable!(id)) : undefined;
  const combinedText = [report?.summary, report?.deliverable].filter(Boolean).join("\n").trim();
  const stagedDiff = activeStagedDiffOf(ticket);
  const hasDeliverableBody = Boolean(combinedText || report?.attachments?.length || report?.overflowAsset || stagedDiff?.hasChanges);
  const evidenceRefs: string[] = [];
  if (combinedText) evidenceRefs.push(ref("report"));
  for (const att of report?.attachments ?? []) evidenceRefs.push(ref("asset", att.id));
  if (report?.overflowAsset) evidenceRefs.push(ref("overflow", report.overflowAsset.id));
  if (stagedDiff?.hasChanges) evidenceRefs.push(ref("staged", stagedDiff.digest ?? "diff"));

  const hasNonAckEvidence = Boolean(
    (combinedText && !ACK_ONLY_DELIVERABLE_RE.test(combinedText))
    || report?.attachments?.length
    || report?.overflowAsset
    || stagedDiff?.hasChanges,
  );
  if (unreadableAsset) {
    criteria.push({ id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `报告引用的产物 ${unreadableAsset} 不可读或已失效。` });
  } else if (report?.state !== "ready" || !hasDeliverableBody || !hasNonAckEvidence || !evidenceRefs.length) {
    criteria.push({ id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: "缺少可读、可验证的成果证据。" });
  } else {
    const gap = detectReportVerificationGap(combinedText);
    criteria.push(compact({ id: "deliverable_evidence", result: gap ? gap.status : ("passed" as const), evidenceRefs, trustLevel: "untrusted" as const, gap: gap?.reason }));
  }

  // Never accept an attachment based on filename/extension alone (MF-06).
  // Only substantive verified content in the report or readable text attachment counts.
  const scrubbedCombined = stripHistoricalResolvedClauses([combinedText, ...(input.extraVerifiedTexts ?? [])].filter(Boolean).join("\n"));
  const attEvidenceTexts: Array<{ id: string; scrubbed: string }> = [];
  for (const att of report?.attachments ?? []) {
    const rawTxt = input.readEvidenceText?.(att.id)?.trim();
    if (rawTxt) attEvidenceTexts.push({ id: att.id, scrubbed: stripHistoricalResolvedClauses(rawTxt) });
  }
  const hasAnyTestFail = hasFailedTestEvidence(scrubbedCombined)
    || attEvidenceTexts.some((a) => hasFailedTestEvidence(a.scrubbed));
  const hasAnyBuildFail = hasFailedBuildEvidence(scrubbedCombined)
    || attEvidenceTexts.some((a) => hasFailedBuildEvidence(a.scrubbed));

  const deliverableCriterion = criteria[criteria.length - 1]!;
  const frozenList = [...readFrozenAcceptanceRequirements(ticket)];
  const frozenIds = new Set(frozenList.map((f) => f.id));
  for (const req of input.requiredCriteria ?? []) {
    const cid = req.id.trim();
    if (!cid.startsWith("acceptance:") || frozenIds.has(cid)) continue;
    frozenIds.add(cid);
    const kind: FrozenAcceptanceRequirement["kind"] = cid === "acceptance:test_evidence" ? "test"
      : cid === "acceptance:build_evidence" ? "build"
        : (cid === "acceptance:artifact_evidence" || cid === "acceptance:artifact_readable") ? "artifact"
          : cid === "acceptance:comparison_evidence" ? "comparison" : "baseline";
    if (kind !== "baseline") frozenList.push({ id: cid, kind, label: `内置验收项 ${cid}` });
  }
  for (const frozen of frozenList) {
    if (deliverableCriterion.result !== "passed") {
      criteria.push(compact({ id: frozen.id, result: deliverableCriterion.result, evidenceRefs: [], trustLevel: "untrusted" as const, gap: deliverableCriterion.gap ?? `冻结验收项（${frozen.label}）未获得有效成果证据。` }));
      continue;
    }
    if (frozen.kind === "test") {
      const testTextOk = !hasAnyTestFail && hasVerifiedTestEvidence(scrubbedCombined, ticket.acceptance);
      const testAssetRefs = hasAnyTestFail ? [] : attEvidenceTexts.filter((a) => hasVerifiedTestEvidence(a.scrubbed, ticket.acceptance)).map((a) => ref("asset", a.id));
      const refs = [...(testTextOk ? [ref("report")] : []), ...testAssetRefs];
      const result: P.VerificationCriterionStatus = hasAnyTestFail ? "failed" : refs.length > 0 ? "passed" : "unverifiable";
      const spec = ticket.acceptance ?? "";
      const required = [
        SPEC_REQUIRES_UNIT_TEST_RE.test(spec) ? "单元测试" : SPEC_REQUIRES_RUNTIME_TEST_RE.test(spec) && "运行测试",
        SPEC_REQUIRES_TYPECHECK_RE.test(spec) && "类型检查", SPEC_REQUIRES_LINT_RE.test(spec) && "静态代码检查",
      ].filter(Boolean).join("、") || "测试";
      const gap = result === "passed" ? undefined : hasAnyTestFail ? "测试或验证证据包含失败计数，未通过验收。"
        : `本任务要求${required}。缺少完整的通过证据，请核对实际执行的检查、结果与局限。`;
      criteria.push(compact({ id: frozen.id, result, evidenceRefs: result === "passed" ? [ref("criterion", "test_evidence"), ...refs] : [], trustLevel: "untrusted" as const, gap }));
    } else if (frozen.kind === "build") {
      const buildTextOk = !hasAnyBuildFail && hasVerifiedBuildEvidence(scrubbedCombined, ticket.acceptance);
      const buildAssetRefs = hasAnyBuildFail ? [] : attEvidenceTexts.filter((a) => hasVerifiedBuildEvidence(a.scrubbed, ticket.acceptance)).map((a) => ref("asset", a.id));
      const refs = [...(buildTextOk ? [ref("report")] : []), ...buildAssetRefs];
      const result: P.VerificationCriterionStatus = hasAnyBuildFail ? "failed" : refs.length > 0 ? "passed" : "unverifiable";
      const gap = result === "passed" ? undefined : hasAnyBuildFail ? "构建或编译证据显示未通过。" : "冻结验收条件要求构建或编译通过，但回报中缺少明确的构建通过结果。";
      criteria.push(compact({ id: frozen.id, result, evidenceRefs: result === "passed" ? [ref("criterion", "build_evidence"), ...refs] : [], trustLevel: "untrusted" as const, gap }));
    } else if (frozen.kind === "artifact") {
      const attRefs = (report?.attachments ?? []).map((a) => ref("asset", a.id)), hasArtifact = attRefs.length > 0;
      criteria.push(compact({ id: frozen.id, result: hasArtifact ? ("passed" as const) : ("unverifiable" as const), evidenceRefs: hasArtifact ? [ref("criterion", "artifact_evidence"), ...attRefs] : [], trustLevel: "untrusted" as const, gap: hasArtifact ? undefined : "冻结验收条件要求提交可读文件或附件产物，但回报未附带文件。" }));
    } else if (frozen.kind === "comparison") {
      const compTextOk = hasVerifiedComparisonEvidence(scrubbedCombined, ticket.acceptance);
      const compAssetRefs = attEvidenceTexts
        .filter((a) => hasVerifiedComparisonEvidence(a.scrubbed, ticket.acceptance))
        .map((a) => ref("asset", a.id));
      const refs = [...(compTextOk ? [ref("report")] : []), ...compAssetRefs];
      const hasComp = refs.length > 0;
      criteria.push(compact({
        id: frozen.id,
        result: hasComp ? ("passed" as const) : ("unverifiable" as const),
        evidenceRefs: hasComp ? [ref("criterion", "comparison_evidence"), ...refs] : [],
        trustLevel: "untrusted" as const,
        gap: hasComp ? undefined : "冻结验收条件要求提供对比分析或前后差异证据，但回报中未见实质对比结论。",
      }));
    } else {
      criteria.push({
        id: frozen.id,
        result: "passed",
        evidenceRefs: [ref("criterion", "acceptance_criteria"), ...evidenceRefs],
        trustLevel: "untrusted",
      });
    }
  }

  for (const req of input.requiredCriteria ?? []) {
    const id = req.id.trim() || "required_criterion";
    if (isReservedBuiltinCriterionId(id)) {
      const existingIdx = criteria.findIndex((c) => c.id === id);
      if (existingIdx >= 0) {
        const cur = criteria[existingIdx]!;
        if (cur.result === "passed" && req.result && req.result !== "passed") {
          criteria[existingIdx] = compact({ ...cur, result: req.result, evidenceRefs: [], gap: req.gap ?? `内置验收项 ${id} 未通过（${req.result}）。` });
        }
      } else if (id === "acceptance:external_effect") {
        const extOk = pendingEffects.length === 0 && deliverableCriterion.result === "passed";
        criteria.push(compact({
          id, result: extOk ? ("passed" as const) : ("unverifiable" as const),
          evidenceRefs: extOk ? [ref("criterion", "external_effect"), ...evidenceRefs] : [],
          trustLevel: "untrusted" as const, gap: extOk ? undefined : (req.gap ?? "外部副作用验收项尚未获得已核实凭据。"),
        }));
      } else {
        criteria.push({ id, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `保留内置验收项 ${id} 严禁由外部报告直接覆盖通过。` });
      }
      continue;
    }
    const trustLevel: P.VerificationEvidenceTrust = "untrusted";
    const rawRefs = [...(req.evidenceRefs ?? [])];
    const allBound = rawRefs.length > 0 && rawRefs.every((r) =>
      isEvidenceRefBoundToCurrent(r, ticket.id, ticket.runEpoch, planRevision, deliverableRevision),
    );
    const requestedStatus = req.result ?? "unverifiable";
    const result: P.VerificationCriterionStatus = requestedStatus === "passed" && !allBound ? "unverifiable" : requestedStatus;
    criteria.push(compact({
      id,
      result,
      evidenceRefs: allBound ? rawRefs : [],
      trustLevel,
      gap: req.gap ?? (requestedStatus === "passed" && !allBound
        ? "验收证据未绑定当前 runEpoch / planRevision / deliverableRevision。"
        : result !== "passed" ? `必需验收项 ${id} 未通过（${result}）。` : undefined),
    }));
  }

  const persistedRej = (ticket as Readonly<TicketWithInternalVerificationMeta>).reviewRejection;
  if (persistedRej && persistedRej.runEpoch === ticket.runEpoch) {
    for (let i = 0; i < criteria.length; i++) {
      const c = criteria[i]!;
      if (c.id === "acceptance_criteria" || c.id === "deliverable_evidence" || c.id.startsWith("acceptance:")) {
        criteria[i] = { ...c, result: persistedRej.status, gap: persistedRej.reason };
      }
    }
  }

  const allCriteriaPassed = criteria.length > 0 && criteria.every((c) => c.result === "passed");
  const allEvidenceBound = criteria.every((c) =>
    c.evidenceRefs.length > 0 && c.evidenceRefs.every((r) =>
      isEvidenceRefBoundToCurrent(r, ticket.id, ticket.runEpoch, planRevision, deliverableRevision),
    ),
  );
  const trustIsolated = criteria.every((c) =>
    isGrantCriterionId(c.id) ? c.trustLevel === "authorization_capable" : c.trustLevel === "untrusted",
  );
  const noPendingEffects = pendingEffects.length === 0;

  let verdict: P.VerificationVerdict;
  let nextAction: P.VerificationNextAction;
  if (allCriteriaPassed && allEvidenceBound && authValid && noPendingEffects && trustIsolated) {
    verdict = "accepted";
    nextAction = "advance";
  } else if (!authValid || pendingEffects.includes("pending_external_permission") || pendingEffects.includes("pending_external_clarification")) {
    verdict = "blocked";
    nextAction = !authValid ? "stop" : "wait_user";
  } else if (criteria.some((c) => c.result === "failed")) {
    verdict = "rework";
    nextAction = (ticket.delegation?.reworkCount ?? 0) >= 1 ? "wait_user" : "rework";
  } else if (criteria.some((c) => c.result === "unverifiable") || !trustIsolated || (allCriteriaPassed && !allEvidenceBound)) {
    verdict = "unverifiable";
    nextAction = ticket.externalExecution?.uncertainReason ? "reconcile" : "wait_user";
  } else {
    verdict = "partial";
    nextAction = pendingEffects.includes("pending_execution_cleanup") ? "reconcile" : "wait_user";
  }

  const firstGap = criteria.find((c) => c.gap)?.gap
    ?? (pendingEffects.length ? `存在未决外部副作用：${pendingEffects.join(", ")}` : undefined);

  return compact({
    ticketId: ticket.id, runEpoch: ticket.runEpoch, planRevision, deliverableRevision,
    criteria, verdict, pendingEffects, nextAction, verifiedAt: now,
    summary: verdict === "accepted"
      ? (detectUntrustedDelegationInjection(combinedText)
          ? "成果已通过结构化验收（已忽略不可信报告中的越权派单/控制指令）。"
          : "成果已通过结构化验收。")
      : firstGap,
  });
}

export function applyReviewObservationToVerification(ticket: P.TicketRecord, reviewText: string, now = Date.now()): void {
  const gap = detectReviewRejectionGap(reviewText);
  if (!gap || !ticket.verification || ticket.verification.runEpoch !== ticket.runEpoch) return;
  const v = ticket.verification;
  (ticket as TicketWithInternalVerificationMeta).reviewRejection = {
    runEpoch: ticket.runEpoch, deliverableRevision: v.deliverableRevision, status: gap.status, reason: gap.reason, at: now,
  };
  ticket.verification = {
    ...v,
    criteria: v.criteria.map((c) =>
      c.id === "acceptance_criteria" || c.id === "deliverable_evidence" || c.id.startsWith("acceptance:")
        ? { ...c, result: gap.status, gap: gap.reason }
        : c),
    verdict: gap.status === "failed" ? "rework" : "unverifiable",
    nextAction: gap.status === "failed" && (ticket.delegation?.reworkCount ?? 0) < 1 ? "rework" : "wait_user",
    verifiedAt: Math.max(v.verifiedAt, now),
    summary: gap.reason,
  };
  clearTicketDeliveryReceipt(ticket);
}

export function isVerificationBoundToCurrentTicket(t: Readonly<P.TicketRecord>): boolean {
  const v = t.verification;
  return Boolean(
    v && v.ticketId === t.id && v.runEpoch === t.runEpoch
    && v.planRevision === computeTicketPlanRevision(t) && v.deliverableRevision === computeDeliverableRevision(t),
  );
}

export function isVerificationAcceptedForCurrentTicket(t: Readonly<P.TicketRecord>): boolean {
  if (
    t.status !== "ready" || t.latestReport?.state !== "ready"
    || Boolean(t.latestReport.readOnlyViolation || t.externalExecution?.readOnlyViolation)
    || Boolean(t.externalExecution?.uncertainReason) || Boolean(t.cleanupPending)
    || hasUnappliedStagedChanges(t) || !isVerificationBoundToCurrentTicket(t)
  ) return false;
  const v = t.verification!;
  if (v.verdict !== "accepted" || v.pendingEffects.length > 0 || v.criteria.length === 0) return false;
  return v.criteria.every((c) =>
    c.result === "passed" && c.evidenceRefs.length > 0
    && c.evidenceRefs.every((r) => isEvidenceRefBoundToCurrent(r, t.id, t.runEpoch, v.planRevision, v.deliverableRevision))
    && (isGrantCriterionId(c.id) ? c.trustLevel === "authorization_capable" : c.trustLevel === "untrusted"));
}

export function readTicketDeliveryReceipt(t: Readonly<P.TicketRecord>): HubTicketDeliveryReceipt | undefined {
  const r = (t as Readonly<TicketWithInternalVerificationMeta>).deliveryReceipt;
  return r && typeof r === "object" && typeof r.ticketId === "string" && typeof r.runEpoch === "number"
    && typeof r.deliverableRevision === "string" && typeof r.publicationRef === "string" ? r : undefined;
}
export function clearTicketDeliveryReceipt(t: P.TicketRecord): void { delete (t as TicketWithInternalVerificationMeta).deliveryReceipt; }
export function stripInternalVerificationMeta(t: P.TicketRecord): void {
  delete (t as TicketWithInternalVerificationMeta).deliveryReceipt;
  delete (t as TicketWithInternalVerificationMeta).frozenAcceptance;
  delete (t as TicketWithInternalVerificationMeta).reviewRejection;
}

export function writeTicketDeliveryReceipt(t: P.TicketRecord, publicationRef: string, now = Date.now()): HubTicketDeliveryReceipt | undefined {
  const ref = publicationRef.trim();
  if (!ref || !isVerificationAcceptedForCurrentTicket(t)) return undefined;
  const deliverableRevision = computeDeliverableRevision(t), delegationId = t.delegation?.id;
  const ownerKey = t.delegation?.owner ? canonicalFingerprint(t.delegation.owner) : undefined;
  const existing = readTicketDeliveryReceipt(t);
  if (existing && existing.ticketId === t.id && existing.runEpoch === t.runEpoch
      && existing.deliverableRevision === deliverableRevision && existing.delegationId === delegationId && existing.ownerKey === ownerKey) {
    return existing;
  }
  const receipt: HubTicketDeliveryReceipt = compact({
    ticketId: t.id, runEpoch: t.runEpoch, deliverableRevision, delegationId, ownerKey, publicationRef: ref, deliveredAt: now,
  });
  (t as TicketWithInternalVerificationMeta).deliveryReceipt = receipt;
  t.updatedAt = Math.max(t.updatedAt, now);
  return receipt;
}

export function isTicketDeliverablePublished(t: Readonly<P.TicketRecord>): boolean {
  if (!isVerificationAcceptedForCurrentTicket(t)) return false;
  const r = readTicketDeliveryReceipt(t), ownerKey = t.delegation?.owner ? canonicalFingerprint(t.delegation.owner) : undefined;
  return Boolean(r && r.ticketId === t.id && r.runEpoch === t.runEpoch && r.deliverableRevision === computeDeliverableRevision(t)
    && r.delegationId === t.delegation?.id && r.ownerKey === ownerKey && r.publicationRef.trim().length > 0);
}

export function containsExactTicketId(text: string | undefined, ticketId: string): boolean {
  const clean = text?.trim(), id = ticketId.trim();
  if (!clean || !id) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "i").test(clean);
}

const CJK_CHAR_RE = /\p{Script=Han}/u;
const GENERIC_DELIVERABLE_BOILERPLATE_RE =
  /(?:模块|功能|任务|工单|子任务|阶段|代码|文件|项目|系统|检查项|指标|结果|报告|结论|最终|全部|所有|已经|均已|都已|已完成|已通过|核查|检查|验证|测试|单测|构建|编译|修改|修复|优化|处理|分析|执行|完成|通过|就绪|无误|正常|成功|交付)/gu;
const GENERIC_VERIFICATION_STATS_STRIP_RE =
  /\b(?:\d+(?:\.\d+)?%?|ms|s|sec|seconds?|mins?|vitest|jest|pytest|mocha|cargo|pnpm|npm|yarn|tsc|typecheck|eslint|biome|lint|tests?|specs?|suites?|files?|cases?|checks?|assertions?|pass(?:ed|ing)?|fail(?:ed|ing|ures?)?|errors?|warnings?|skip(?:ped)?|ran|run|executed|total|all|green|clean|ok|succeeded|completed?|build|built|compile[ds]?|compilation|bundle[ds]?|coverage|in|with|and|of|zero|no)\b|(?:单元测试|集成测试|回归测试|端到端测试|验收测试|类型检查|代码检查|测试套件|测试用例|测试文件|测试|单测|用例|套件|构建|编译|打包|核查|检查|验证|验收|运行|执行|耗时|通过率|覆盖率|全部|所有|全量|总计|共计|共|均已|都已|均|都|已经|已|通过|失败|报错|错误|异常|告警|跳过|完成|成功|全绿|无误|正常|就绪|零|无|个|条|项|处|次)/giu;

function normalizeDeliverableChars(raw: string | undefined): string {
  return (raw ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function isGenericVerificationStatsText(raw: string): boolean {
  const rem = normalizeDeliverableChars(raw.replace(GENERIC_VERIFICATION_STATS_STRIP_RE, " "));
  return rem.length < (CJK_CHAR_RE.test(rem) ? 3 : 6);
}

function distinctiveDeliverableChars(rawSrc: string, title?: string, goal?: string): string {
  let cleaned = rawSrc;
  if (title?.trim()) cleaned = cleaned.split(title.trim()).join(" ");
  if (goal?.trim()) cleaned = cleaned.split(goal.trim()).join(" ");
  cleaned = cleaned.replace(GENERIC_DELIVERABLE_BOILERPLATE_RE, " ").replace(GENERIC_VERIFICATION_STATS_STRIP_RE, " ");
  return normalizeDeliverableChars(cleaned);
}

function extractTicketSubjectAnchors(t: Readonly<P.TicketRecord>): string[] {
  const out = new Set<string>();
  const addIfDistinct = (raw: string | undefined) => {
    const stripped = normalizeDeliverableChars((raw ?? "").replace(GENERIC_DELIVERABLE_BOILERPLATE_RE, " "));
    if (stripped.length >= (CJK_CHAR_RE.test(stripped) ? 2 : 4)) out.add(stripped);
  };
  for (const src of [t.title, t.goal]) {
    const clean = (src ?? "").replace(/^[^:：]{1,16}[:：]\s*/, "").replace(/^子任务\s*T-\S+\s*/i, "").trim();
    addIfDistinct(clean);
    const stem = /^([\p{Script=Han}A-Za-z0-9]{2,6}?)(?:安全|模块|功能|页面|服务|接口|组件|流程|系统|部分|逻辑|账单|令牌|预热|索引|限流|审计|核查|检查)/u.exec(clean)?.[1];
    addIfDistinct(stem);
    if (/^[\p{Script=Han}]{4,8}$/u.test(clean)) addIfDistinct(clean.slice(2));
  }
  for (const name of [t.memberExecution?.name, t.agentAssignment?.requestedName]) {
    const n = normalizeDeliverableChars(name);
    if (n.length >= 2 && n !== "coder" && n !== "worker" && n !== "reviewer") out.add(n);
  }
  return [...out];
}

export function matchesCurrentDeliverableContent(replyText: string | undefined, t: Readonly<P.TicketRecord>): boolean {
  const cleanReply = replyText?.trim();
  if (!cleanReply || !t.latestReport || !isVerificationBoundToCurrentTicket(t)) return false;
  if (/\bT-(?:[A-Z0-9]+-)*\d+\b/i.test(cleanReply) && !containsExactTicketId(cleanReply, t.id)) return false;
  const normReply = normalizeDeliverableChars(cleanReply);
  if (normReply.length < 10) return false;
  const normGoal = normalizeDeliverableChars(t.goal);
  const normTitle = normalizeDeliverableChars(t.title);
  const subjectAnchors = extractTicketSubjectAnchors(t);
  const subjectAnchored = subjectAnchors.length === 0 || subjectAnchors.some((a) => normReply.includes(a));

  // 1. Complete verbatim deliverable (or summary when distinct from title/goal and non-generic) reproduced in full.
  for (const rawSrc of [t.latestReport.deliverable, t.latestReport.summary]) {
    const trimmed = rawSrc?.trim();
    if (!trimmed || isGenericVerificationStatsText(trimmed)) continue;
    const normSrc = normalizeDeliverableChars(trimmed);
    const minFullLen = CJK_CHAR_RE.test(normSrc) ? 10 : 20;
    if (normSrc.length < minFullLen || normReply.length < normSrc.length) continue;
    if (!normReply.includes(normSrc)) continue;
    if ((normGoal && normGoal.includes(normSrc)) || (normTitle && normTitle.includes(normSrc))) continue;
    return true;
  }

  // 2. Complete standalone substantive clause from `deliverable` (never mid-clause sliding windows or generic test stats),
  //    simultaneously requiring ticket subject attribution AND distinctive non-generic domain content.
  if (!subjectAnchored) return false;
  const rawDeliv = t.latestReport.deliverable?.trim();
  if (!rawDeliv) return false;
  for (const rawClause of rawDeliv.split(/[，,。；;！!\n\r]+/u)) {
    const clause = rawClause.trim();
    if (!clause || isGenericVerificationStatsText(clause)) continue;
    const candidates = [clause];
    for (const prefix of [t.goal?.trim(), t.title?.trim()]) {
      if (!prefix) continue;
      const noun = prefix.replace(/^(?:检查|核查|修复|优化|处理|分析|验证)\s*/u, "").trim();
      if (noun.length >= 2 && clause.startsWith(noun)) {
        const stripped = clause.slice(noun.length).trim();
        if (stripped && !isGenericVerificationStatsText(stripped)) candidates.push(stripped);
      }
    }
    for (const cand of candidates) {
      const normCand = normalizeDeliverableChars(cand);
      const minClauseLen = CJK_CHAR_RE.test(normCand) ? 7 : 16;
      if (normCand.length < minClauseLen || !normReply.includes(normCand)) continue;
      if ((normGoal && normGoal.includes(normCand)) || (normTitle && normTitle.includes(normCand))) continue;
      const dist = distinctiveDeliverableChars(cand, t.title, t.goal);
      if (dist.length >= (CJK_CHAR_RE.test(normCand) ? 4 : 10)) return true;
    }
  }
  return false;
}

/**
 * Strict ticket attribution for deferred follow-up replies (MF-07):
 * matches explicit ticket ID or current-version deliverable content (never 2-word overlap).
 */
export function doesReplyReferenceTicket(replyText: string | undefined, t: Readonly<P.TicketRecord>): boolean {
  return containsExactTicketId(replyText, t.id) || matchesCurrentDeliverableContent(replyText, t);
}

const CRIT_ID_STOPWORDS = new Set(["crit", "criterion", "criteria", "req", "required", "check", "chk", "step", "wave", "item", "goal", "task", "plan", "must", "should", "need", "pass", "passed", "passing", "verify", "verified", "verification", "real", "true", "done", "ready", "complete", "completed", "evidence", "result", "results", "output", "status", "the", "and", "for", "with", "from", "into", "all", "any", "xfer", "ext", "err", "enospc"]);
const CRIT_TEST_TOKENS = new Set(["unit", "e2e", "integration", "regression", "test", "tests", "spec", "specs", "vitest", "jest", "pytest", "mocha", "typecheck", "tsc", "eslint", "biome", "lint"]);
const CRIT_BUILD_TOKENS = new Set(["build", "builds", "compile", "compilation", "bundle"]);
const CRIT_SYNONYMS: Record<string, readonly string[]> = { lark: ["飞书"], github: ["提交", "仓库", "镜像", "commit", "repo"], runbook: ["手册", "运维"], synth: ["汇总", "复盘", "报告"], synthesis: ["汇总", "复盘", "报告"], arch: ["归档"], archive: ["归档"], spark: ["邮件"], mail: ["邮件"], db: ["数据库"], database: ["数据库"], doc: ["文档", "手册"], docs: ["文档", "手册"], log: ["日志"], logs: ["日志"], audit: ["审计", "核查"], pay: ["支付"], payment: ["支付"], billing: ["账单", "计费", "结算"], auth: ["鉴权", "授权"], deploy: ["发布", "发版"], release: ["发布", "发版"], canary: ["金丝雀", "压测", "切流"], perf: ["延迟", "压测", "性能"], latency: ["延迟"], rollback: ["回滚"] };
const OFF_TOPIC_NOISE_RE = /(?:午餐|午饭|早餐|早饭|晚餐|晚饭|食堂|下午茶|奶茶|拼单|点餐|外卖|今天天气)/u;

export function verifyCustomCriterionEvidence(
  criterionId: string, criterionDescription: string | undefined, evidenceTexts: readonly string[],
  hints?: { stepTitle?: string; goalSummary?: string; usedSource?: string },
): { status: "passed" | "failed" | "unverifiable"; gap?: string } {
  const rawCorpus = evidenceTexts.map((t) => t.trim()).filter(Boolean).join("\n");
  if (!rawCorpus) return { status: "unverifiable", gap: `必需验收项 ${criterionId} 缺少可读证据文本。` };
  const scrubbed = stripHistoricalResolvedClauses(rawCorpus), spec = `${criterionId} ${criterionDescription ?? ""}`.trim();
  const isTestSpec = (SPEC_REQUIRES_RUNTIME_TEST_RE.test(spec) || SPEC_REQUIRES_TYPECHECK_RE.test(spec) || SPEC_REQUIRES_LINT_RE.test(spec)) && !ACCEPTANCE_NEGATED_TEST_RE.test(spec);
  if (isTestSpec) {
    if (hasFailedTestEvidence(scrubbed)) return { status: "failed", gap: `验收项 ${criterionId} 关联证据包含失败测试或错误计数。` };
    if (!hasVerifiedTestEvidence(scrubbed, spec)) return { status: "unverifiable", gap: `验收项 ${criterionId} 要求测试或静态/类型检查通过，但证据未包含对应类别的真实通过结果。` };
  }
  const isBuildSpec = (/\b(?:build|compile|compilation|bundle)\b|(?:构建|编译|打包)/iu.test(spec)) && !ACCEPTANCE_NEGATED_BUILD_RE.test(spec);
  if (isBuildSpec) {
    if (hasFailedBuildEvidence(scrubbed)) return { status: "failed", gap: `验收项 ${criterionId} 关联证据显示构建失败。` };
    if (!hasVerifiedBuildEvidence(scrubbed, criterionDescription || criterionId)) return { status: "unverifiable", gap: `验收项 ${criterionId} 要求构建或编译通过，但证据缺少真实构建成功结果。` };
  }
  if ((/\b(?:before[-_ ]and[-_ ]after|comparison)\b|(?:前后对比|前后差异|对比报告|对比分析)/iu.test(spec)) && !hasVerifiedComparisonEvidence(scrubbed, criterionDescription || criterionId)) {
    return { status: "unverifiable", gap: `验收项 ${criterionId} 要求对比分析证据，但证据未见实质对比结论。` };
  }
  if (OFF_TOPIC_NOISE_RE.test(rawCorpus) && !OFF_TOPIC_NOISE_RE.test(`${spec} ${hints?.stepTitle ?? ""} ${hints?.goalSummary ?? ""}`)) {
    return { status: "unverifiable", gap: `验收项 ${criterionId} 引用的证据内容与任务目标无关。` };
  }
  const ascii = [...new Set((spec.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).filter((t) => !CRIT_ID_STOPWORDS.has(t) && !/^p30\d$/.test(t) && !(isTestSpec && CRIT_TEST_TOKENS.has(t)) && !(isBuildSpec && CRIT_BUILD_TOKENS.has(t))))];
  let cjkClean = spec;
  if (isTestSpec) cjkClean = cjkClean.replace(/(?:单元测试|集成测试|回归测试|端到端测试|验收测试|测试套件|测试用例|测试|单测|用例|断言|类型检查|代码检查|代码规范检查|静态检查|静态分析|语法检查|格式检查)/gu, " ");
  if (isBuildSpec) cjkClean = cjkClean.replace(/(?:生产构建|项目构建|全量构建|构建|编译|打包)/gu, " ");
  cjkClean = cjkClean.replace(GENERIC_DELIVERABLE_BOILERPLATE_RE, " ").replace(/(?:必须|需要|应当|应该|确保|务必|可验证|已验证|标准|条件|要求|提供|包含|附带|记录|内容|事项|步骤|波次|全部|所有|通过|成功|完成|达成|达标|就绪|正常|无误|合规|干净|全绿|零错误|无错误|零失败)/gu, " ");
  const cjk: string[] = [];
  for (const run of cjkClean.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (run.length <= 3) cjk.push(run);
    else for (let i = 0; i <= run.length - 2; i++) cjk.push(run.slice(i, i + 2));
  }
  if (!ascii.length && !cjk.length) return { status: "passed" };
  const hay = `${rawCorpus}\n${hints?.usedSource ?? ""}`.toLowerCase();
  const matched = ascii.some((t) => hay.includes(t) || (CRIT_SYNONYMS[t]?.some((syn) => hay.includes(syn)) ?? false)) || cjk.some((t) => hay.includes(t));
  return matched ? { status: "passed" } : { status: "unverifiable", gap: `验收项 ${criterionId} 与证据内容缺少领域词对应支撑。` };
}
