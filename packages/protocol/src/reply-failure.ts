import type { ChatDisplayItem, KuloLanguage, LiveStreamState } from "./domain.js";
import type { ModelTimeoutReason } from "./model-timeouts.js";

const stages = {
  admission: ["接收后入队", "queue admission"],
  external: ["外部处理结果核对", "external result verification"],
  context: ["准备上下文", "context preparation"],
  model_start: ["等待模型开始输出", "model startup"],
  model_stream: ["模型输出", "model output"],
  tool: ["工具执行", "tool execution"],
  continuation: ["工具执行后续答", "continuation after tool use"],
  publication: ["回复发表", "reply publication"],
} as const;
const timeouts = {
  first_response_timeout: ["首响应超时", "first response timeout"],
  idle_timeout: ["停流超时", "idle timeout"],
  total_timeout: ["总时限超时", "total timeout"],
} as const satisfies Record<ModelTimeoutReason, readonly [string, string]>;
const paths = {
  builtin: ["内置", "built-in"],
  acp: ["ACP", "ACP"],
} as const;
const signals = {
  authority_changed: ["权限或控制权变更", "authority change"],
  reasoning_state_rejected: ["推理状态被拒绝", "reasoning state rejection"],
  upstream_http_401: ["上游 HTTP 401", "upstream HTTP 401"],
  upstream_http_403: ["上游 HTTP 403", "upstream HTTP 403"],
  upstream_http_429: ["上游 HTTP 429", "upstream HTTP 429"],
  upstream_http_5xx: ["上游 HTTP 5xx", "upstream HTTP 5xx"],
  connection_error: ["连接错误", "connection error"],
} as const;

export type ReplyFailureSignal = keyof typeof signals;

/** Structured fields of a Hub-generated failure notice. Unrelated notes share the meta slot. */
export type ReplyFailureMeta = {
  sourceMessageId: number;
  failureTaskId?: number;
  failureStage?: keyof typeof stages;
  timeoutCategory?: ModelTimeoutReason;
  hubVersion?: string;
  path?: keyof typeof paths;
  failureSignal?: ReplyFailureSignal;
  retryable?: true;
};

type Notice = Pick<ChatDisplayItem, "id" | "role" | "meta" | "voiceSummary">;
const validId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;

export function parseReplyFailureSignal(value: unknown): ReplyFailureSignal | undefined {
  return typeof value === "string" && Object.hasOwn(signals, value)
    ? value as ReplyFailureSignal
    : undefined;
}

export function isReplyFailureNotice(notice: Notice): notice is Notice & {
  meta: Record<string, unknown> & Pick<ReplyFailureMeta, "sourceMessageId">;
} {
  const { id, role, meta, voiceSummary } = notice;
  if (role !== "system_note" || voiceSummary || !validId(id) || !validId(meta?.sourceMessageId) || meta.sourceMessageId >= id) return false;
  // A failure before task creation or an unconfirmed external handoff can have no task ID.
  return validId(meta.failureTaskId) || meta.failureStage === "admission" || meta.failureStage === "external";
}

/** A source alone can have several failed attempts. Never join them by text or recency. */
export function matchesReplyFailure(notice: Notice, failure: NonNullable<LiveStreamState["runFailure"]>): boolean {
  if (!isReplyFailureNotice(notice)) return false;
  if (failure.sourceMessageId !== undefined && failure.sourceMessageId !== notice.meta.sourceMessageId) return false;
  if (failure.noticeId !== undefined) return failure.noticeId === notice.id;
  return notice.meta.path !== "acp" && validId(failure.taskId) && notice.meta.failureTaskId === failure.taskId &&
    failure.sourceMessageId === notice.meta.sourceMessageId;
}

/** Local, user-initiated copy only. Never interpolate note text, identifiers or free-form diagnostics. */
export function formatReplyHandoff(notice: Notice, language: KuloLanguage): string | undefined {
  if (!isReplyFailureNotice(notice)) return;
  const en = language === "en";
  const unknown = en ? "unknown" : "未知";
  const own = (key: keyof ReplyFailureMeta): unknown => (Object.hasOwn(notice.meta, key) ? notice.meta[key] : undefined);
  const label = (dict: Record<string, readonly [string, string]>, key: unknown) =>
    typeof key === "string" && Object.hasOwn(dict, key) ? dict[key]![en ? 1 : 0] : unknown;
  const path = label(paths, own("path"));
  const stage = label(stages, own("failureStage"));
  const timeout = label(timeouts, own("timeoutCategory"));
  const signal = label(signals, own("failureSignal"));
  const hubVersion = own("hubVersion");
  const version = typeof hubVersion === "string" && /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/.test(hubVersion) ? hubVersion : unknown;
  return en ? [
    "# Kulo reply troubleshooting",
    `- The Hub version at the time was ${version}. That record does not prove the Hub has been upgraded.`,
    `- The recorded path was ${path}. The recorded stage was ${stage}. The timeout category was ${timeout}.`,
    `- The observed signal was ${signal}. The root cause is unknown.`,
    "",
    "## Synthetic reproduction",
    "- In an isolated chat, use a mock model and read-only tools. Prepare two requests with distinct, known answers.",
    "- Follow the recorded path. If evidence is missing, trace each stage first.",
    "- Simulate the recorded interruption on the first request only. Send the second request, then resume the first and check which answer belongs to each.",
    "",
    "## Minimal fix and verification",
    "- Compare the last confirmed result with the next step. Fix only the verified gap and reuse completed work.",
    "- Keep the first failure record. Remove the fault and retest the original path on the target Hub. Check for missing, duplicate or misdirected replies.",
    "- Report code changes, local passes, the actual target Hub version tested and whether the fault recurs. Keep the earlier results.",
    "- Check counterexamples. Stop or revoke access to prevent automatic continuation. Verify that unconfirmed actions are not replayed automatically. A disconnect alone cannot establish a model failure.",
  ].join("\n") : [
    "# Kulo 回复排查说明",
    `- 事发时 Hub 版本${version === unknown ? unknown : "为 " + version}，不能据此推定当前已升级。`,
    `- 记录路径为${path === "ACP" ? " ACP" : path}，记录阶段为${stage}，超时类别为${timeout}。`,
    `- 可观测信号为${signal}。根因未知。`,
    "",
    "## 合成复现",
    "- 在隔离会话里使用模拟模型和只读工具，准备两条答案已知、彼此不同的测试消息。",
    "- 沿原路径测试。缺少关键记录时，先分阶段记录实际结果。",
    "- 只在第一条模拟已记录的中断。发出第二条，收到回复后再继续第一条，核对两条回复的归属。",
    "",
    "## 最小改法与复验",
    "- 从最后一次成功的步骤查起，只改确认出错的环节，复用已完成的结果。",
    "- 保留首次失败记录。移除模拟故障，在目标 Hub 沿原路径再试，检查漏答、重复执行和答错对象。",
    "- 分别记录仅改代码、本机通过、实际目标版本的实测结果。若复发，保留前后两次证据。",
    "- 再验反例。主动停止或撤权后不能自动继续，未确认动作不可自动重放。仅凭设备断线不能判定模型失败。",
  ].join("\n");
}
