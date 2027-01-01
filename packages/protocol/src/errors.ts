import { EXTERNAL_CLIENT_KIND_LABELS, parseMainBrainProviderId } from "./external-agents.js";
import { isRecord } from "./zod-common.js";

export const CONTEXT_AUTHORITY_CHANGED = "本轮上下文校验未通过，已停止请求。请重新发送。";
const LEGACY_CONTEXT_AUTHORITY_CHANGED = "本轮上下文授权已变更，已停止请求。请重新发送。";
export const isContextCheckFailure = (detail?: string) =>
  detail === CONTEXT_AUTHORITY_CHANGED || detail === LEGACY_CONTEXT_AUTHORITY_CHANGED;

export type FriendlyErrorKind =
  | "user_abort" | "upstream_disabled" | "auth" | "quota" | "forbidden"
  | "model_not_found" | "image_payload_invalid" | "multimodal_unsupported"
  | "context_overflow" | "context_invalidated" | "rate_limit" | "gateway_unavailable" | "turn_limit"
  | "interrupted" | "unknown";
export interface FriendlyErrorInput { reason?: string; detail?: string; rawMessage?: string; modelId?: string; provider?: string }
export interface FriendlyErrorDescriptor {
  kind: FriendlyErrorKind; title: string; hint: string; statusCode?: number; rawDetail?: string;
  retryable: boolean; suggestModelSettings: boolean; isUserAbort: boolean;
}

// These cases describe what can be repeated safely. Rendering must never
// promote a lost acknowledgement to a retryable gateway error.
const recoveryCopy = {
  main_brain_launch_timeout: ["启动超时", "请求尚未发给模型，可以重试。", "Startup timed out", "The request was not sent to the model. You can retry.", true],
  main_brain_timeout: ["主对话超时", "执行结果还未确认，请先核对原操作，避免重复执行。", "Main chat timed out", "The result is unconfirmed. Check the original operation before repeating it.", false],
  main_brain_launch_disconnect: ["启动时连接中断", "请求尚未发给模型。连接恢复后可以重试。", "Disconnected during startup", "The request was not sent to the model. Retry when the connection returns.", true],
  main_brain_disconnect: ["主对话连接中断", "执行结果还未确认，请先核对原操作，避免重复执行。", "Main chat disconnected", "The result is unconfirmed. Check the original operation before repeating it.", false],
  main_brain_dispatch_rejected: ["任务未提交", "任务参数未通过检查，后台任务没有开始。可以重试。", "Task not submitted", "The task failed input validation and did not start. You can retry.", true],
  main_brain_dispatched: ["后台已接收任务", "请查看原任务的进度，无需再次提交。", "Task accepted", "Check the existing task for updates. No need to submit it again.", false],
  main_brain_partial: ["已有内容送达", "请先查看已收到的内容，只补充缺少的部分，避免重复发送。", "Content already delivered", "Check what arrived and request only the missing items to avoid duplicate delivery.", false],
  main_brain_unconfirmed: ["执行结果待确认", "还不能确认哪些操作已完成，请先核对原记录，避免重复执行。", "Result unconfirmed", "Check which operations completed before repeating the request.", false],
} as const;
export type MainBrainRecoveryReason = keyof typeof recoveryCopy;
export function isMainBrainRecoveryReason(reason?: string): reason is MainBrainRecoveryReason {
  return !!reason && Object.hasOwn(recoveryCopy, reason);
}
/** A newer Hub may send a receipt this client cannot interpret. A status
 * word in its detail is not evidence that the original request never ran. */
export function unknownMainBrainReason(reason?: string): boolean {
  return !!reason?.startsWith("main_brain_") && !isMainBrainRecoveryReason(reason) && !resolveMainBrainErrorCopy(reason);
}
export function mainBrainRecoveryDescriptor(reason: MainBrainRecoveryReason, language?: string, brand?: string): FriendlyErrorDescriptor {
  const [zh, hintZh, en, hintEn, retryable] = recoveryCopy[reason];
  const english = language?.toLowerCase().startsWith("en");
  return {
    kind: "interrupted", title: [brand, english ? en : zh].filter(Boolean).join(" "), hint: english ? hintEn : hintZh,
    retryable, suggestModelSettings: false, isUserAbort: false,
  };
}

/** Mask API keys, bearer tokens, and key parameters from error diagnostics. */
export const redactSecrets = (text: string): string => text
  .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-••••")
  .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, "Bearer ••••")
  .replace(/("api[_-]?key"\s*:\s*")[^"]+(")/gi, "$1••••$2")
  .replace(/(api[_-]?key=)[^\s&"']+/gi, "$1••••");

function parseSingleErrorLayer(raw: string): { statusCode?: number; message?: string; errorType?: string; errorCode?: string } {
  let statusCode: number | undefined, body = raw.trim();
  const prefix = /^(\d{3})\s*[:：\-]?\s*([\s\S]*)$/.exec(body);
  if (prefix && Number(prefix[1]) >= 400 && Number(prefix[1]) <= 599) { statusCode = Number(prefix[1]); body = (prefix[2] ?? "").trim(); }
  const parseObj = (s: string) => { try { const v = JSON.parse(s); return isRecord(v) ? v : null; } catch { return null; } };
  const sIdx = body.indexOf("{"), eIdx = body.lastIndexOf("}");
  const obj = body ? (parseObj(body) ?? (sIdx >= 0 && eIdx > sIdx ? parseObj(body.slice(sIdx, eIdx + 1)) : null)) : null;
  if (obj) {
    const err = isRecord(obj.error) ? obj.error : null;
    const msg = [err?.message, obj.message, obj.detail, typeof obj.error === "string" ? obj.error : undefined].find((v): v is string => typeof v === "string" && v.length > 0);
    const type = [err?.type, obj.type].find((v): v is string => typeof v === "string" && v.length > 0);
    const code = err?.code ?? obj.code ?? err?.status ?? obj.status;
    if (typeof code === "number" && code >= 400 && code <= 599) statusCode ??= code;
    return { ...(statusCode !== undefined ? { statusCode } : {}), ...(msg ? { message: msg.trim() } : {}), ...(type ? { errorType: type.trim() } : {}), ...(code !== undefined && code !== "" ? { errorCode: String(code).trim() } : {}) };
  }
  const embedded = /\b(400|401|402|403|404|413|415|422|429|500|502|503|504)\b/.exec(body);
  if (embedded) statusCode ??= Number(embedded[1]);
  return { ...(statusCode !== undefined ? { statusCode } : {}), ...(body ? { message: body } : {}) };
}

/** Recursively unwrap HTTP status prefixes and nested upstream JSON error payloads into clean diagnostic fields. */
export function extractUpstreamErrorInfo(raw: string): { statusCode?: number; cleanMessage?: string; errorType?: string; errorCode?: string; combinedText: string } {
  let current = raw.trim(), statusCode: number | undefined, errorType: string | undefined, errorCode: string | undefined, cleanMessage: string | undefined;
  const fragments = [current];
  for (let depth = 0; depth < 3 && current; depth++) {
    const layer = parseSingleErrorLayer(current);
    statusCode ??= layer.statusCode; errorType ??= layer.errorType; errorCode ??= layer.errorCode;
    if (!layer.message) break;
    fragments.push((cleanMessage = layer.message));
    if (layer.message === current) break;
    current = layer.message;
  }
  return {
    ...(statusCode !== undefined ? { statusCode } : {}), ...(cleanMessage ? { cleanMessage } : {}),
    ...(errorType ? { errorType } : {}), ...(errorCode ? { errorCode } : {}),
    combinedText: fragments.filter(Boolean).join("\n"),
  };
}

const truncateRedacted = (s: string) => { const safe = redactSecrets(s); return safe.length > 2000 ? `${safe.slice(0, 2000)}…` : safe; };
const hasAny = (haystack: string, terms: readonly string[]) => terms.some((t) => haystack.includes(t));

/** Extract the positive step/turn count from `turn_limit` detail/rawMessage (e.g. `"60 turns"`). */
export function parseTurnLimitStepCount(input: FriendlyErrorInput): number | undefined {
  for (const raw of [input.detail, input.rawMessage]) {
    const text = raw?.trim();
    const hit = text ? /\b(\d+)\s*(?:turns?|steps?|步|轮)\b/i.exec(text) ?? /^(\d+)$/.exec(text) : null;
    const count = hit ? Number(hit[1]) : NaN;
    if (Number.isSafeInteger(count) && count >= 1 && count <= 100_000) return count;
  }
  return undefined;
}

const BRAND_PREFIX_LABELS = [...new Set(Object.values(EXTERNAL_CLIENT_KIND_LABELS))]
  .sort((a, b) => b.length - a.length);

export function resolveMainBrainBrandLabel(input: Pick<FriendlyErrorInput, "provider" | "detail" | "rawMessage">): string | undefined {
  const kind = parseMainBrainProviderId(input.provider);
  if (kind) return EXTERNAL_CLIENT_KIND_LABELS[kind];
  for (const raw of [input.detail, input.rawMessage]) {
    const text = raw?.trim();
    if (!text) continue;
    for (const label of BRAND_PREFIX_LABELS) {
      if (!text.startsWith(label)) continue;
      const next = text.slice(label.length, label.length + 1);
      if (!next || /^[\s'’.,:;!?，。：；！？、()（）\-—]$/u.test(next)) return label;
    }
  }
  return undefined;
}

function resolveMainBrainErrorCopy(reason: string, brand?: string): [FriendlyErrorKind, string, string, boolean] | undefined {
  const b = brand ?? "主脑";
  const prefix = brand ? `${brand} ` : "主脑";
  switch (reason) {
    case "main_brain_quota":
      return ["quota", `${prefix}订阅额度暂时不足`, `${b} 订阅额度暂时用完，未自动切换付费 API。请稍后重试，或在「模型设置」切换其他模型。`, true];
    case "main_brain_offline":
      return ["gateway_unavailable", `${prefix}设备当前离线`, `当前没有在线的 ${b} 设备可用，未自动切换付费 API。请检查设备连接，或在「模型设置」切换其他模型。`, true];
    case "main_brain_auth":
      return ["auth", `${prefix}登录状态已过期`, `${b} 登录态已过期，请重新登录后重试，或在「模型设置」暂时切换其他模型。`, true];
    case "main_brain_credential_refresh":
      return ["auth", `${prefix}凭据刷新失败`, `${b} 刷新登录授权失败或超时，未自动切换付费 API。请检查网络或代理规则后稍后重试，或在「模型设置」切换其他模型。`, true];
    case "main_brain_isolation":
      return ["forbidden", `${prefix}隔离校验未通过`, `检测到 ${b} 运行环境未通过安全隔离校验，已中止启动。请检查本机配置，或在「模型设置」切换其他模型。`, false];
    case "main_brain_model":
      return ["model_not_found", `${prefix}当前模型不可用`, `${b} 未能识别当前选中的模型，未自动切换付费 API。请刷新客户端模型列表，或在「模型设置」切换其他模型。`, true];
    case "main_brain":
      return ["unknown", `${prefix}未能完成本次回复`, `${b} 本次执行意外中断，未自动切换付费 API。请点击「重试」，或在「模型设置」切换其他模型。`, true];
    default:
      return undefined;
  }
}
const IMAGE_CONTEXT_TERMS = ["image", "base64", "data:", "mime", "vision", "multimodal", "图片", "图像"];
const IMAGE_PAYLOAD_DIRECT = ["invalid base64", "expected a base64-encoded", "invalid image", "unsupported image format", "image is too large", "could not process image", "corrupt image", "malformed image"];
const IMAGE_PAYLOAD_CONTEXTUAL = ["invalid_value", "could not decode", "exceeds maximum", "too large", "url is not accessible", "error while downloading", "failed to download", "invalid data url", "not a valid base64"];
const MULTIMODAL_UNSUPPORTED_TERMS = [
  "does not support image", "doesn't support image", "do not support image", "does not support vision", "doesn't support vision",
  "does not support multimodal", "image input is not supported", "image inputs are not supported", "images are not supported",
  "image_url is not supported", "image_url is only supported", "vision is not supported", "multimodal is not supported",
  "multimodal input is not supported", "not a vision model", "not a multimodal model", "not multimodal", "no vision support",
  "no endpoints found that support image", "cannot process image", "cannot read image", "unknown variant `image_url`",
  "不支持图片", "不支持图像", "不支持视觉", "不支持多模态",
];

type RuleCtx = { reason?: string; haystack: string; statusCode?: number; errorType?: string; errorCode?: string; hasImageContext: boolean };
type ErrorRule = readonly [(c: RuleCtx) => boolean, FriendlyErrorKind, string, string | ((m?: string) => string), boolean?, boolean?];

const ERROR_RULES: readonly ErrorRule[] = [
  [({ haystack }) => hasAny(haystack, ["request was aborted", "context canceled", "operation was aborted", "stream cancelled"]),
    "interrupted", "上游模型连接意外中断", "模型网关或上游服务在未收到停止指令时中断了本次连接（并非你手动停止）。点击「重试」即可继续生成。", true, false],
  [({ haystack, errorType, statusCode }) =>
    hasAny(haystack, ["disabled in this account", "violation of terms of service", "account has been disabled", "account is deactivated", "auth_unavailable", "no auth available", "channel_disabled", "暂无可用通道", "无可用渠道"])
    || (errorType === "upstream_error" && (statusCode === 403 || statusCode === 503)),
    "upstream_disabled", "上游模型通道当前不可用",
    (m) => m
      ? `网关上游为模型「${m}」分配的账号或渠道已被停用或暂无可用号池（并非图片或附件上传失败）。请前往「模型设置」切换其他可用模型，或检查网关上游渠道。`
      : "当前模型在网关上游的账号或渠道已被停用或暂无可用号池（并非图片或附件上传失败）。请前往「模型设置」切换其他可用模型，或检查网关上游渠道状态。"],
  [({ haystack, statusCode }) => statusCode === 401 || hasAny(haystack, ["invalid_api_key", "incorrect api key", "unauthorized", "authentication_error", "api key not valid", "无效的令牌", "身份验证失败"]),
    "auth", "模型接口鉴权失败", "接口密钥（API Key）无效、已过期或未填写。请前往「模型设置」更新密钥后再重试。"],
  [({ haystack, statusCode, errorCode }) => statusCode === 402 || errorCode === "1308" || /"code"\s*:\s*"?1308(?![0-9])/.test(haystack)
    || hasAny(haystack, [
      "insufficient_quota", "quota exceeded", "credit balance", "no credits remaining", "out of credits", "insufficient credits", "billing_not_active",
      "subscription_sharing_usage_limit_exceeded", "subscription_sharing_workplace_individual_usage_limit_exceeded",
      "usage_limit_reached", "gousagelimiterror", "freeusagelimiterror", "monthly usage limit reached",
      "out of budget", "specified api usage limits", "余额不足", "额度不足", "欠费",
    ]),
    "quota", "模型额度或账户余额不足", "当前网关账户或密钥可用额度已耗尽。请充值、更换密钥，或在「模型设置」中切换其他模型。"],
  [({ reason, haystack, statusCode }) => reason === "no_model" || statusCode === 404 || hasAny(haystack, ["model_not_found", "model not found", "unknown model", "does not exist", "未找到模型", "模型不存在"]),
    "model_not_found", "未找到当前配置的模型",
    (m) => m
      ? `网关不支持或未开通模型「${m}」，也可能网关地址填写有误。请在「模型设置」中检测连接并改选可用模型。`
      : "当前网关不支持所选模型名称，或网关地址有误。请在「模型设置」中检测连接并改选可用模型。"],
  [({ haystack, statusCode, hasImageContext }) =>
    (statusCode === undefined || [400, 413, 415, 422].includes(statusCode)) && (
      hasAny(haystack, IMAGE_PAYLOAD_DIRECT) || (hasImageContext && (
        hasAny(haystack, IMAGE_PAYLOAD_CONTEXTUAL) || (haystack.includes("exceeds ") && haystack.includes("mb"))
        || (haystack.includes("base64") && hasAny(haystack, ["invalid", "decode", "malformed", "corrupt"]))
      ))),
    "image_payload_invalid", "图片数据无效或超出限制", "发送给模型的图片数据可能已损坏、格式不受支持或体积超出接口限制（无需切换模型）。请重新读取或压缩图片后再重试。", true, false],
  [({ haystack, statusCode, hasImageContext }) =>
    (statusCode === undefined || [400, 415, 422].includes(statusCode)) && (
      hasAny(haystack, MULTIMODAL_UNSUPPORTED_TERMS) || (haystack.includes("unsupported content type") && haystack.includes("image"))
      || (haystack.includes("only supported by certain models") && hasImageContext)
      || /\b(?:image_url|image\s+inputs?|images|vision|multimodal)\b[^.\n]{0,40}\b(?:not\s+supported|unsupported)\b/.test(haystack)),
    "multimodal_unsupported", "当前模型不支持图片理解", "所选模型无法处理图片输入。请在「模型设置」中切换支持视觉理解的多模态模型后再重试。"],
  [({ haystack, statusCode }) => statusCode === 413 || hasAny(haystack, ["context_length_exceeded", "maximum context length", "prompt is too long", "too many tokens", "上下文过长", "超出最大长度"]),
    "context_overflow", "对话内容超出模型上下文上限", "当前话题累计消息或附件体积超出了模型窗口限制。建议新建一个话题继续提问，或切换长上下文模型。", false, true],
  [({ haystack, statusCode }) => statusCode === 403 || hasAny(haystack, ["forbidden", "permission_denied", "access denied", "无权访问"]),
    "forbidden", "模型服务拒绝了本次请求", "网关或上游权限策略拦截了本次请求（例如当前密钥无该模型权限或触发风控）。可尝试在「模型设置」切换模型或检查网关权限。"],
  [({ haystack, statusCode }) => statusCode === 429 || hasAny(haystack, ["rate_limit", "rate limit", "too many requests", "请求过于频繁", "并发超限"]),
    "rate_limit", "模型请求过于频繁", "当前模型通道触发了速率或并发限制，稍等片刻后点击「重试」即可恢复。", true, false],
  [({ haystack, statusCode }) => (statusCode !== undefined && statusCode >= 500)
    || hasAny(haystack, ["fetch failed", "econnrefused", "enotfound", "etimedout", "econnreset", "socket hang up", "timed out", "timeout", "bad gateway", "service unavailable", "gateway timeout"]),
    "gateway_unavailable", "模型网关连接异常或响应超时", "无法稳定连接到模型网关或上游响应超时。请稍后点击「重试」，若持续出现请前往「模型设置」检查网关地址与网络。"],
  [({ reason, statusCode }) => reason === "model_error" || statusCode !== undefined,
    "unknown", "模型服务暂时未能完成回复", "调用模型接口时返回异常响应。可点击「重试」再试一次，或展开下方诊断信息排查网关与模型配置。"],
];

/** Translate raw Hub / pi-durable / upstream gateway errors into friendly Chinese diagnostics. */
export function describeKuloError(input: FriendlyErrorInput): FriendlyErrorDescriptor {
  const reason = input.reason?.trim(), detail = input.detail?.trim(), rawMessage = input.rawMessage?.trim(), modelLabel = input.modelId?.trim();
  if (reason === "aborted" && !detail && !rawMessage) {
    return { kind: "user_abort", title: "已停止生成", hint: "当前回复已手动停止。", retryable: true, suggestModelSettings: false, isUserAbort: true };
  }
  const parts = [reason && !(reason === "model_error" && detail) ? reason : "", detail ?? "", rawMessage && rawMessage !== detail ? rawMessage : ""].filter(Boolean);
  const rawDetail = parts.length ? truncateRedacted(parts.join(" · ")) : undefined;
  const sourceText = detail || rawMessage || "", info = extractUpstreamErrorInfo(sourceText);
  const make = (kind: FriendlyErrorKind, title: string, hint: string, retryable: boolean, suggestModelSettings: boolean, customRaw: string | null = rawDetail ?? null): FriendlyErrorDescriptor => ({
    kind, title, hint, retryable, suggestModelSettings, isUserAbort: false,
    ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}), ...(customRaw ? { rawDetail: customRaw } : {}),
  });

  // Durable reports local context checks as model errors too. Only match the
  // exact Hub detail, never a quoted message in an upstream error payload.
  if ((!reason || reason === "model_error") && isContextCheckFailure(sourceText)) {
    return make("context_invalidated", "本轮上下文校验未通过", "为避免使用未经确认的对话内容，Kulo 已停止本轮回复。请重新发送原消息。", false, false, null);
  }
  if (reason === "turn_limit") {
    const steps = parseTurnLimitStepCount(input);
    return make("turn_limit", "已达到单轮执行步数上限", steps !== undefined ? `本轮已执行 ${steps} 步，为避免长时间空转已自动暂停。点击「继续生成」即可接着往下执行。` : "为避免循环调用，本轮已自动暂停。点击「继续生成」即可接着往下执行。", true, false);
  }
  if (reason === "interrupted" || reason === "restart_limit" || (reason === "aborted" && Boolean(detail))) {
    return make("interrupted", "回复生成意外中断", "运行中断或服务重启导致本轮未完成，点击「重试」即可继续生成。", true, false);
  }
  if (isMainBrainRecoveryReason(reason)) {
    const desc = mainBrainRecoveryDescriptor(reason, "zh", resolveMainBrainBrandLabel(input));
    return detail ? { ...desc, hint: redactSecrets(detail) } : desc;
  }
  if (unknownMainBrainReason(reason)) {
    return mainBrainRecoveryDescriptor("main_brain_unconfirmed", "zh", resolveMainBrainBrandLabel(input));
  }
  const mainBrain = reason ? resolveMainBrainErrorCopy(reason, resolveMainBrainBrandLabel(input)) : undefined;
  if (mainBrain) {
    const extraRaw = rawMessage && rawMessage !== detail ? truncateRedacted(rawMessage) : undefined;
    return make(mainBrain[0], mainBrain[1], (sourceText ? redactSecrets(sourceText) : "") || mainBrain[2], mainBrain[3], true, extraRaw ?? null);
  }
  const haystack = [reason ?? "", info.combinedText, info.errorType ?? "", info.errorCode ?? ""].join("\n").toLowerCase();
  const rule = ERROR_RULES.find(([match]) => match({ reason, haystack, statusCode: info.statusCode, errorType: info.errorType, errorCode: info.errorCode, hasImageContext: hasAny(haystack, IMAGE_CONTEXT_TERMS) }));
  if (rule) {
    const [, kind, title, hint, retryable = true, suggest = true] = rule;
    return make(kind, title, typeof hint === "function" ? hint(modelLabel) : hint, retryable, suggest);
  }
  const clean = info.cleanMessage ? redactSecrets(info.cleanMessage) : "";
  return make("unknown", "操作未能完成", clean && clean.length <= 180 ? clean : "请求处理过程中遇到异常，请稍后重试。", false, false, rawDetail && rawDetail !== clean ? rawDetail : null);
}
