import { createHash } from "node:crypto";

const SCHEDULER_PATH = "packages/hub/src/scheduler-report.ts";
const PROMPTS_PATH = "packages/hub/src/prompts/events-and-jobs.ts";
const FLAG = "deliveryReportVariant";
const MAX_LEN = 320;
const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const BASELINE = "For written reports compare the actual file against the summary, including figures, units and exclusions.";
const REMAINDER = " If they disagree, withhold the file. Check the source and correct the deliverable before publishing it. Never just repeat one of the conflicting numbers.";
const FN_ANCHOR = "export function formatWorkerRelayMessage(params: {\n  previewOnly?: boolean; ownExecution?: boolean;";
const PARAMS_ANCHOR = "  uncertainReason?: ExternalAgentUncertainReason; hasNativeSession?: boolean; acpMainBrain?: boolean; cannotResume?: boolean;\n}): string {";
const PARAMS_NEXT = PARAMS_ANCHOR.replace("\n}", "\n  " + FLAG + "?: boolean;\n}");
const STAGED_PREFIX = '      "Staged artifacts (pending review — NOT yet published to the user):",\n      JSON.stringify(attachmentItems),\n';
const STAGED_ANCHOR = STAGED_PREFIX + "      " + JSON.stringify(BASELINE + REMAINDER) + ",";
const PROMPT_GUARD = "params." + FLAG + ' && !params.ownExecution && report.state === "ready" && !ov && !rv && !params.previewOnly && !acpMainBrain';
const PRIMARY_CALL = "const relayText = formatWorkerRelayMessage(";
const SCHEDULER_ANCHOR = [
  "    const relayText = formatWorkerRelayMessage(compact({",
  "      ticketId, title, role: cur.memberExecution?.name ?? role, previewOnly: cur.memberExecution?.previewOnly, boardId, reviewTicketId, report, stagedLines, sources, uncertainReason, hasNativeSession,",
  '      acpMainBrain: isAcpOrigin, cannotResume, acceptance, noStagedFiles, ownExecution: cur.executionRoute?.kind === "own",',
  "      assetToolsAvailable, brief: inlineBrief ?? await readOwnExecutionBrief(tx, cur, deps.uploads, deps.redact),",
  "      artifactPreviews: await reportArtifactPreviews(tx, cur, deps.uploads),",
  "    }));",
].join("\n");
const SCHEDULER_NEXT = [
  "    const " + FLAG + ' = cur.originTopicId === "root" && !isAcpOrigin && cur.status === "ready" && report.state === "ready"',
  // Only the historical delegated relay is part of this experiment.
  '      && cur.executionVersion === "member-v1" && cur.executionRoute === undefined',
  '      && cur.memberExecution?.scope === "private" && cur.memberExecution.mode === "delegated" && !cur.memberExecution.previewOnly',
  "      && !cur.memberExecution.assistant.mainBrain && !cur.externalExecution && !hasNativeSession && !cur.relayAssistant?.mainBrain",
  "      && !others.length && !receipt.combined?.length && !receipt.combinedPrimary",
  "      && !report.overflowAsset && !cur.latestReport?.overflowAsset && !report.readOnlyViolation && !report.question && !cur.waiting",
  "      && Boolean(report.attachments?.length);",
  SCHEDULER_ANCHOR.replace("noStagedFiles,", "noStagedFiles, " + FLAG + ","),
].join("\n");

const hashPair = (scheduler, prompts) => createHash("sha256")
  .update(JSON.stringify([[SCHEDULER_PATH, scheduler], [PROMPTS_PATH, prompts]]))
  .digest("hex");

function assertUnique(source, anchor, label) {
  const index = source.indexOf(anchor);
  if (index < 0) throw new Error("未找到锚点：" + label);
  if (source.indexOf(anchor, index + 1) >= 0) throw new Error("锚点重复：" + label);
  return index;
}

function replaceOnce(source, anchor, nextText, label) {
  const index = assertUnique(source, anchor, label);
  const out = source.slice(0, index) + nextText + source.slice(index + anchor.length);
  if (out === source) throw new Error("源码未产生变更：" + label);
  return out;
}

function validateReplacement(replacement) {
  if (typeof replacement !== "string") throw new Error("替换文案必须为字符串。");
  if (CTRL.test(replacement)) throw new Error("替换文案不能包含控制字符或换行符。");
  if (!replacement.trim() || replacement.length > MAX_LEN) throw new Error("替换文案长度须为 1 至 " + MAX_LEN + " 个有效字符。");
  if (replacement.trim() === BASELINE) throw new Error("替换文案与基线句子相同，未产生变更。");
}

/**
 * @param {{ scheduler: string; prompts: string; replacement: string }} input
 * @returns {Readonly<{ scheduler: string; prompts: string; parentHash: string; candidateHash: string }>}
 */
export function planDeliveryVariant({ scheduler, prompts, replacement }) {
  if (typeof scheduler !== "string" || !scheduler) throw new Error("scheduler 源码必须为非空字符串。");
  if (typeof prompts !== "string" || !prompts) throw new Error("prompts 源码必须为非空字符串。");
  validateReplacement(replacement);
  if (scheduler.includes(FLAG) || prompts.includes(FLAG)) throw new Error("源码已包含变体字段，拒绝重复改写。");
  assertUnique(scheduler, PRIMARY_CALL, "scheduler-report 主调用");
  const nextScheduler = replaceOnce(scheduler, SCHEDULER_ANCHOR, SCHEDULER_NEXT, "scheduler-report 主格式化调用");
  const fnIdx = assertUnique(prompts, FN_ANCHOR, "formatWorkerRelayMessage 声明");
  const paramsIdx = assertUnique(prompts, PARAMS_ANCHOR, "formatWorkerRelayMessage 参数类型");
  const stagedIdx = assertUnique(prompts, STAGED_ANCHOR, "staged artifacts 基线校验块");
  assertUnique(prompts, BASELINE, "written reports 基线校验句");
  if (!(fnIdx < paramsIdx && paramsIdx < stagedIdx)) throw new Error("formatWorkerRelayMessage 锚点顺序异常。");
  const nextLine = "      (" + PROMPT_GUARD + " ? " + JSON.stringify(replacement) + " : " + JSON.stringify(BASELINE) + ") + " + JSON.stringify(REMAINDER) + ",";
  let nextPrompts = replaceOnce(prompts, PARAMS_ANCHOR, PARAMS_NEXT, "formatWorkerRelayMessage 参数类型");
  nextPrompts = replaceOnce(nextPrompts, STAGED_ANCHOR, STAGED_PREFIX + nextLine, "staged artifacts 基线校验块");
  const parentHash = hashPair(scheduler, prompts);
  const candidateHash = hashPair(nextScheduler, nextPrompts);
  if (nextScheduler === scheduler || nextPrompts === prompts || candidateHash === parentHash) throw new Error("候选变体与基线源码未产生变更。");
  return Object.freeze({ scheduler: nextScheduler, prompts: nextPrompts, parentHash, candidateHash });
}
