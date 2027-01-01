import {
  describeKuloError, mainBrainRecoveryDescriptor, type ExternalAgentRun,
  type MainBrainRecoveryReason, type MainBrainRunFailure,
} from "@kulo/protocol";
import { compact } from "./core/validation.js";

export type MainBrainErrorCategory = "quota_exhausted" | "offline" | "auth_expired" | "credential_refresh_failed" | "isolation_failed" | "model_unavailable" | "runtime_error" | "timeout" | "disconnect";

/** Only these facts may be stored on a historical notice. Never store a
 * provider message, the failed tool input, model text or a session ID. */
export type MainBrainRecovery = {
  reason: MainBrainRecoveryReason;
  cause?: MainBrainErrorCategory;
  ticketId?: string;
  totalTimeout?: true;
};
export interface FailureEvidence {
  receipt: MainBrainRunFailure["receipt"] | "dispatched" | "partial";
  cause?: MainBrainRunFailure["cause"];
  ticketId?: string;
  totalTimeout?: true;
}

export interface RecoveryTurn {
  conversationId: number;
  runId: string;
  runEpoch?: number;
  inputEntryIds: number[];
  dispatchedInput?: number;
  dispatchedTicketId?: string;
  assetPublished?: boolean;
  sawTool?: boolean;
  failedRun?: FailureEvidence;
  recovery?: MainBrainRecovery;
}

/** Inspect replies can omit all previously streamed events. Only take a
 * positive no-effect receipt from the exact run we launched. */
export function observeFailedRun(a: RecoveryTurn, run: ExternalAgentRun, submitted: boolean) {
  if (run.mainBrainFailure && (run.id !== a.runId || run.runEpoch !== a.runEpoch || run.taskId !== `main-brain-conv-${a.conversationId}`)) {
    return { receipt: "unconfirmed" as const };
  }
  const fact = run.mainBrainFailure;
  const totalTimeout = run.uncertainReason === "timeout";
  const cause = totalTimeout ? "timeout" as const : fact?.cause ?? (run.uncertainReason === "disconnect" && !fact ? "disconnect" as const : undefined);
  const unsafe = run.state === "uncertain" || a.sawTool || run.events.some(e => e.type === "tool");
  let receipt = fact?.receipt ?? "submitted";
  if (receipt === "not_submitted" && (submitted || a.sawTool)) receipt = "unconfirmed";
  if (receipt === "submitted" && (unsafe || cause)) receipt = "unconfirmed";
  return compact({ receipt, cause, totalTimeout: totalTimeout ? true as const : undefined });
}

export function failureEvidence(a: RecoveryTurn, unverified: boolean): FailureEvidence | undefined {
  const fallback = a.failedRun ?? (unverified ? { receipt: "unconfirmed" as const } : undefined);
  if (a.assetPublished) return { ...fallback, receipt: "partial" };
  if (a.dispatchedInput !== undefined) {
    if (a.dispatchedInput !== a.inputEntryIds.at(-1)) return { ...fallback, receipt: "unconfirmed" };
    return compact({ ...fallback, receipt: "dispatched" as const, ticketId: a.dispatchedTicketId });
  }
  return fallback;
}

export function recoveryForFailure(cause: MainBrainErrorCategory, evidence?: FailureEvidence): MainBrainRecovery | undefined {
  const { receipt, ticketId, totalTimeout } = evidence ?? {};
  const reason: MainBrainRecoveryReason | undefined = receipt === "partial" ? "main_brain_partial"
    : receipt === "dispatched" ? "main_brain_dispatched"
    : receipt === "dispatch_rejected" ? "main_brain_dispatch_rejected"
    : cause === "timeout" ? (receipt === "not_submitted" ? "main_brain_launch_timeout" : "main_brain_timeout")
    : cause === "disconnect" ? (receipt === "not_submitted" ? "main_brain_launch_disconnect" : "main_brain_disconnect")
    : receipt === "unconfirmed" ? "main_brain_unconfirmed" : undefined;
  if (!reason) return;
  return compact({ reason, cause, totalTimeout, ticketId: ticketId && /^T-\d{1,20}$/.test(ticketId) ? ticketId : undefined });
}

const causes: Partial<Record<MainBrainErrorCategory, readonly [string, string]>> = {
  timeout: ["主对话超时", "Main chat timed out"],
  disconnect: ["主对话连接中断", "Main chat disconnected"],
  quota_exhausted: ["配额已用完", "Quota reached"],
  auth_expired: ["登录已过期", "Sign-in expired"],
  credential_refresh_failed: ["凭据刷新失败", "Credential refresh failed"],
  model_unavailable: ["当前模型不可用", "Model unavailable"],
  offline: ["设备离线", "Device offline"],
};
export function recoveryText(r: MainBrainRecovery, language?: string, brand?: string) {
  const en = language?.toLowerCase().startsWith("en");
  const d = mainBrainRecoveryDescriptor(r.reason, language, brand);
  const cause = r.cause && causes[r.cause]?.[en ? 1 : 0];
  const useCause = cause && r.reason !== "main_brain_launch_timeout" && r.reason !== "main_brain_launch_disconnect";
  const title = useCause ? [brand, cause].filter(Boolean).join(" ") : d.title;
  const accepted = r.reason === "main_brain_dispatched"
    ? (en ? `Task${r.ticketId ? " " + r.ticketId : ""} was accepted. ` : `后台已接收任务${r.ticketId ? " " + r.ticketId : ""}。`)
    : "";
  const delivered = r.reason === "main_brain_partial" ? (en ? "Some content was delivered. " : "已有内容送达。") : "";
  const detail = (cause ? accepted + delivered : "") + d.hint;
  return title + (en ? ". " : "。") + detail;
}

export function replayBlocked(reason?: string) {
  return !!reason?.startsWith("main_brain_") && !describeKuloError({ reason }).retryable;
}
