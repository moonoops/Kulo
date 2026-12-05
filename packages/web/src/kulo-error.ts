import {
  describeKuloError,
  parseTurnLimitStepCount,
  redactSecrets,
  type FriendlyErrorDescriptor,
  type FriendlyErrorInput,
  type FriendlyErrorKind,
} from "@kulo/protocol";
import { getLanguage } from "./kulo-i18n";

type MainBrainErrorReason =
  | "main_brain_quota"
  | "main_brain_offline"
  | "main_brain_auth"
  | "main_brain_isolation"
  | "main_brain";

const MAIN_BRAIN_MESSAGES: Record<
  MainBrainErrorReason,
  {
    kind: FriendlyErrorKind;
    retryable: boolean;
    zh: Pick<FriendlyErrorDescriptor, "title" | "hint">;
    en: Pick<FriendlyErrorDescriptor, "title" | "hint">;
  }
> = {
  main_brain_quota: {
    kind: "quota",
    retryable: true,
    zh: {
      title: "Antigravity 配额已达上限",
      hint: "Antigravity 订阅额度暂时用完，未自动切换付费 API。请稍后重试，或在「模型设置」切换其他模型。",
    },
    en: {
      title: "Antigravity quota reached",
      hint: "Antigravity subscription quota is temporarily exhausted. Wait for quota to refresh, or switch models in Models.",
    },
  },
  main_brain_offline: {
    kind: "gateway_unavailable",
    retryable: true,
    zh: {
      title: "Antigravity 设备离线",
      hint: "当前没有在线的 Antigravity 设备可响应主对话。请检查设备连接，或在「模型设置」切换其他模型。",
    },
    en: {
      title: "Antigravity device offline",
      hint: "No online Antigravity device is available for main chat. Check device connectivity, or switch models in Models.",
    },
  },
  main_brain_auth: {
    kind: "auth",
    retryable: true,
    zh: {
      title: "Antigravity 登录已过期",
      hint: "Antigravity 账号登录态已过期，请重新登录后重试，或在「模型设置」切换其他模型。",
    },
    en: {
      title: "Antigravity sign-in expired",
      hint: "Antigravity authentication has expired. Sign in again on the host device, or switch models in Models.",
    },
  },
  main_brain_isolation: {
    kind: "forbidden",
    retryable: false,
    zh: {
      title: "Antigravity 隔离校验未通过",
      hint: "主脑运行环境未通过安全隔离校验，已中止启动。请检查本机配置，或在「模型设置」切回其他模型。",
    },
    en: {
      title: "Antigravity isolation check failed",
      hint: "Antigravity main-brain launch was blocked by the safety isolation check. Check local configuration, or switch models in Models.",
    },
  },
  main_brain: {
    kind: "unknown",
    retryable: true,
    zh: {
      title: "Antigravity 主对话中断",
      hint: "Antigravity 主对话执行意外中断。你可以直接重试，或在「模型设置」切换其他模型。",
    },
    en: {
      title: "Antigravity main chat interrupted",
      hint: "The Antigravity main chat session was interrupted. Retry, or switch models in Models.",
    },
  },
};

export function describeLocalizedKuloError(input: FriendlyErrorInput): FriendlyErrorDescriptor {
  const error = describeKuloError(input);
  const reason = input.reason?.trim();
  if (reason && Object.hasOwn(MAIN_BRAIN_MESSAGES, reason)) {
    const meta = MAIN_BRAIN_MESSAGES[reason as MainBrainErrorReason];
    const copy = getLanguage() === "en" ? meta.en : meta.zh;
    const rawGuidance = input.detail?.trim() || input.rawMessage?.trim() || "";
    const serverGuidance = rawGuidance ? redactSecrets(rawGuidance) : "";
    return {
      ...error,
      kind: meta.kind,
      title: copy.title,
      hint: serverGuidance || copy.hint,
      retryable: meta.retryable,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (getLanguage() !== "en") return error;

  const model = input.modelId?.trim();
  const turnLimitSteps = error.kind === "turn_limit" ? parseTurnLimitStepCount(input) : undefined;
  const messages: Record<FriendlyErrorKind, Pick<FriendlyErrorDescriptor, "title" | "hint">> = {
    user_abort: {
      title: "Generation stopped",
      hint: "This reply was stopped manually.",
    },
    upstream_disabled: {
      title: "Upstream model unavailable",
      hint: model
        ? `The gateway's upstream account or channel for “${model}” is disabled or unavailable. Choose another model in Models, or check the gateway's upstream channels.`
        : "The gateway's upstream account or channel is disabled or unavailable. Choose another model in Models, or check the gateway's upstream channels.",
    },
    auth: {
      title: "Model authentication failed",
      hint: "The API key is missing, invalid, or expired. Update it in Models, then retry.",
    },
    quota: {
      title: "Model quota or account balance exhausted",
      hint: "The gateway account or API key has no remaining quota. Add credit, replace the key, or choose another model in Models.",
    },
    forbidden: {
      title: "Model service denied the request",
      hint: "The gateway or upstream access policy blocked this request. Check model permissions or choose another model in Models.",
    },
    model_not_found: {
      title: "Configured model not found",
      hint: model
        ? `The gateway does not support or enable “${model}”, or its URL is incorrect. Test the connection and choose an available model in Models.`
        : "The gateway does not support the selected model, or its URL is incorrect. Test the connection and choose an available model in Models.",
    },
    image_payload_invalid: {
      title: "Invalid or oversized image payload",
      hint: "The image data sent to the model may be corrupted, in an unsupported format, or over the provider's size limit (no need to switch models). Re-read or compress the image, then retry.",
    },
    multimodal_unsupported: {
      title: "This model does not support images",
      hint: "The selected model cannot process image input. Choose a model with image support in Models, then retry.",
    },
    context_overflow: {
      title: "Conversation exceeds the model's context limit",
      hint: "This topic's messages or attachments exceed the model's context window. Start a new topic or choose a model with a larger context window.",
    },
    rate_limit: {
      title: "Too many model requests",
      hint: "The model channel reached its rate or concurrency limit. Wait a moment, then retry.",
    },
    gateway_unavailable: {
      title: "Model gateway unavailable or timed out",
      hint: "The model gateway could not be reached reliably, or the upstream response timed out. Retry shortly. If this continues, check the gateway URL and network in Models.",
    },
    turn_limit: {
      title: "Execution step limit reached",
      hint: turnLimitSteps !== undefined
        ? turnLimitSteps === 1
          ? "This turn paused after 1 step to avoid extended loops. Select Continue to resume."
          : `This turn paused after ${turnLimitSteps} steps to avoid extended loops. Select Continue to resume.`
        : "This turn paused automatically to avoid repeated tool calls. Select Continue to resume.",
    },
    interrupted: {
      title: "Reply interrupted",
      hint: "Execution was interrupted or the service restarted before this turn finished. Select Retry to continue.",
    },
    unknown: error.suggestModelSettings ? {
      title: "The model could not complete the reply",
      hint: "The model service returned an unexpected response. Retry, or open diagnostics to check the gateway and model settings.",
    } : {
      title: "Could not complete the operation",
      hint: "The request could not be completed. Try again shortly.",
    },
  };

  return { ...error, ...messages[error.kind] };
}
