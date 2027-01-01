import {
  describeKuloError, isMainBrainRecoveryReason, mainBrainRecoveryDescriptor, parseTurnLimitStepCount, redactSecrets, resolveMainBrainBrandLabel, unknownMainBrainReason,
  type FriendlyErrorDescriptor, type FriendlyErrorInput, type FriendlyErrorKind,
} from "@kulo/protocol";
import { getLanguage, translate as t } from "./kulo-i18n";

/** A stage comes from the Hub. Never infer it from a provider's error text or elapsed time. */
function replyStage(stage: string | undefined) {
  switch (stage) {
    case "context": return t("准备上下文", "Preparing context");
    case "model_start": return t("等待模型首次响应", "Waiting for the first response");
    case "model_stream": return t("接收模型回复", "Receiving the response");
    case "tool": return t("执行工具", "Running a tool");
    case "continuation": return t("继续回复", "Continuing the response");
    case "publication": return t("发表回复", "Publishing the response");
  }
}

export function describeReplyFailure(input: FriendlyErrorInput & { stage?: string }): FriendlyErrorDescriptor {
  const desc = describeLocalizedKuloError(input);
  const stage = replyStage(input.stage);
  return stage && !desc.isUserAbort ? { ...desc, title: `${stage} · ${desc.title}` } : desc;
}

type MainBrainReason = "main_brain_quota" | "main_brain_offline" | "main_brain_auth" | "main_brain_credential_refresh" | "main_brain_isolation" | "main_brain_model" | "main_brain";
function resolveLocalizedMainBrainMessage(
  reason: MainBrainReason,
  brand?: string,
): readonly [FriendlyErrorKind, boolean, string, string, string, string] {
  const zhPrefix = brand ? `${brand} ` : "主脑";
  const zhBrand = brand ?? "主脑";
  const enBrand = brand ?? "Main brain";
  switch (reason) {
    case "main_brain_quota":
      return ["quota", true, `${zhPrefix}配额已达上限`, `${zhBrand} 订阅额度暂时用完，未自动切换付费 API。请稍后重试，或在「模型设置」切换其他模型。`,
        `${enBrand} quota reached`, `${enBrand} subscription quota is temporarily exhausted. Wait for quota to refresh, or switch models in Models.`];
    case "main_brain_offline":
      return ["gateway_unavailable", true, `${zhPrefix}设备离线`, `当前没有在线的 ${zhBrand} 设备可响应主对话。请检查设备连接，或在「模型设置」切换其他模型。`,
        `${enBrand} device offline`, `No online ${enBrand} device is available for main chat. Check device connectivity, or switch models in Models.`];
    case "main_brain_auth":
      return ["auth", true, `${zhPrefix}登录已过期`, `${zhBrand} 账号登录态已过期，请重新登录后重试，或在「模型设置」切换其他模型。`,
        `${enBrand} sign-in expired`, `${enBrand} authentication has expired. Sign in again on the host device, or switch models in Models.`];
    case "main_brain_credential_refresh":
      return ["auth", true, `${zhPrefix}凭据刷新失败`, `${zhBrand} 刷新登录授权失败或超时，未自动切换付费 API。请检查网络或代理规则后稍后重试，或在「模型设置」切换其他模型。`,
        `${enBrand} credential refresh failed`, `${enBrand} failed or timed out while refreshing credentials. Check network/proxy rules and retry shortly, or switch models in Models.`];
    case "main_brain_isolation":
      return ["forbidden", false, `${zhPrefix}隔离校验未通过`, `${zhBrand} 运行环境未通过安全隔离校验，已中止启动。请检查本机配置，或在「模型设置」切回其他模型。`,
        `${enBrand} isolation check failed`, `${enBrand} main-brain launch was blocked by the safety isolation check. Check local configuration, or switch models in Models.`];
    case "main_brain_model":
      return ["model_not_found", true, `${zhPrefix}当前模型不可用`, `${zhBrand} 未能识别当前选中的模型，未自动切换付费 API。请刷新模型列表，或在「模型设置」切换其他模型。`,
        `${enBrand} model unavailable`, `${enBrand} does not advertise the selected model. Refresh models or switch models in Models.`];
    case "main_brain":
      return ["unknown", true, `${zhPrefix}主对话中断`, `${zhBrand} 主对话执行意外中断。你可以直接重试，或在「模型设置」切换其他模型。`,
        `${enBrand} main chat interrupted`, `The ${enBrand} main chat session was interrupted. Retry, or switch models in Models.`];
  }
}
const MAIN_BRAIN_REASONS = new Set<string>(["main_brain_quota", "main_brain_offline", "main_brain_auth", "main_brain_credential_refresh", "main_brain_isolation", "main_brain_model", "main_brain"]);

const EN_STATIC: Partial<Record<FriendlyErrorKind, readonly [string, string]>> = {
  user_abort: ["Generation stopped", "This reply was stopped manually."],
  auth: ["Model authentication failed", "The API key is missing, invalid, or expired. Update it in Models, then retry."],
  quota: ["Model quota or account balance exhausted", "The gateway account or API key has no remaining quota. Add credit, replace the key, or choose another model in Models."],
  forbidden: ["Model service denied the request", "The gateway or upstream access policy blocked this request. Check model permissions or choose another model in Models."],
  image_payload_invalid: ["Invalid or oversized image payload",
    "The image data sent to the model may be corrupted, in an unsupported format, or over the provider's size limit (no need to switch models). Re-read or compress the image, then retry."],
  multimodal_unsupported: ["This model does not support images", "The selected model cannot process image input. Choose a model with image support in Models, then retry."],
  context_overflow: ["Conversation exceeds the model's context limit",
    "This topic's messages or attachments exceed the model's context window. Start a new topic or choose a model with a larger context window."],
  context_invalidated: ["Kulo could not verify the conversation context",
    "Kulo stopped this reply to avoid using unverified content. Send your original message again."],
  rate_limit: ["Too many model requests", "The model channel reached its rate or concurrency limit. Wait a moment, then retry."],
  gateway_unavailable: ["Model gateway unavailable or timed out",
    "The model gateway could not be reached reliably, or the upstream response timed out. Retry shortly. If this continues, check the gateway URL and network in Models."],
  interrupted: ["Reply interrupted", "Execution was interrupted or the service restarted before this turn finished. Select Retry to continue."],
};

export function describeLocalizedKuloError(input: FriendlyErrorInput): FriendlyErrorDescriptor {
  const error = describeKuloError(input);
  const reason = input.reason?.trim();
  if (unknownMainBrainReason(reason)) {
    return mainBrainRecoveryDescriptor("main_brain_unconfirmed", getLanguage(), resolveMainBrainBrandLabel(input));
  }
  if (isMainBrainRecoveryReason(reason)) {
    const desc = mainBrainRecoveryDescriptor(reason, getLanguage(), resolveMainBrainBrandLabel(input));
    // The same Hub message also stands alone as a historical notice.
    // Keep any distinct cause or ticket reference when the card has a title.
    const standalone = desc.title + t("。", ". ") + desc.hint;
    return !input.detail?.trim() || error.hint === standalone ? desc : { ...desc, hint: error.hint };
  }
  if (reason && MAIN_BRAIN_REASONS.has(reason)) {
    const [kind, retryable, zhTitle, zhHint, enTitle, enHint] = resolveLocalizedMainBrainMessage(
      reason as MainBrainReason,
      resolveMainBrainBrandLabel(input),
    );
    const en = getLanguage() === "en";
    const raw = input.detail?.trim() || input.rawMessage?.trim() || "";
    return {
      ...error, kind, retryable, suggestModelSettings: true, isUserAbort: false,
      title: en ? enTitle : zhTitle, hint: (raw ? redactSecrets(raw) : "") || (en ? enHint : zhHint),
    };
  }
  if (getLanguage() !== "en") return error;
  const entry = EN_STATIC[error.kind];
  if (entry) return { ...error, title: entry[0], hint: entry[1] };

  const model = input.modelId?.trim();
  if (error.kind === "upstream_disabled") {
    return {
      ...error, title: "Upstream model unavailable",
      hint: `The gateway's upstream account or channel${model ? ` for “${model}”` : ""} is disabled or unavailable. Choose another model in Models, or check the gateway's upstream channels.`,
    };
  }
  if (error.kind === "model_not_found") {
    return {
      ...error, title: "Configured model not found",
      hint: `The gateway does not support${model ? ` or enable “${model}”` : " the selected model"}, or its URL is incorrect. Test the connection and choose an available model in Models.`,
    };
  }
  if (error.kind === "turn_limit") {
    const steps = parseTurnLimitStepCount(input);
    const reasonText = steps === undefined ? "automatically to avoid repeated tool calls" : `after ${steps} ${steps === 1 ? "step" : "steps"} to avoid extended loops`;
    return { ...error, title: "Execution step limit reached", hint: `This turn paused ${reasonText}. Select Continue to resume.` };
  }
  return error.suggestModelSettings
    ? { ...error, title: "The model could not complete the reply", hint: "The model service returned an unexpected response. Retry, or open diagnostics to check the gateway and model settings." }
    : { ...error, title: "Could not complete the operation", hint: "The request could not be completed. Try again shortly." };
}
