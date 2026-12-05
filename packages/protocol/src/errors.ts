export type FriendlyErrorKind =
  | "user_abort"
  | "upstream_disabled"
  | "auth"
  | "quota"
  | "forbidden"
  | "model_not_found"
  | "image_payload_invalid"
  | "multimodal_unsupported"
  | "context_overflow"
  | "rate_limit"
  | "gateway_unavailable"
  | "turn_limit"
  | "interrupted"
  | "unknown";

export interface FriendlyErrorInput {
  reason?: string;
  detail?: string;
  rawMessage?: string;
  modelId?: string;
}

export interface FriendlyErrorDescriptor {
  kind: FriendlyErrorKind;
  title: string;
  hint: string;
  statusCode?: number;
  rawDetail?: string;
  retryable: boolean;
  suggestModelSettings: boolean;
  isUserAbort: boolean;
}

/** Mask API keys, bearer tokens, and key parameters from error diagnostics. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-••••")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, "Bearer ••••")
    .replace(/("api[_-]?key"\s*:\s*")[^"]+(")/gi, "$1••••$2")
    .replace(/(api[_-]?key=)[^\s&"']+/gi, "$1••••");
}

interface ParsedUpstreamLayer {
  statusCode?: number;
  message?: string;
  errorType?: string;
  errorCode?: string;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const sliced = JSON.parse(trimmed.slice(start, end + 1));
        if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function parseSingleErrorLayer(raw: string): ParsedUpstreamLayer {
  let statusCode: number | undefined;
  let body = raw.trim();

  const prefixMatch = /^(\d{3})\s*[:：\-]?\s*([\s\S]*)$/.exec(body);
  if (prefixMatch) {
    const code = Number(prefixMatch[1]);
    if (code >= 400 && code <= 599) {
      statusCode = code;
      body = (prefixMatch[2] ?? "").trim();
    }
  }

  const obj = parseJsonObjectSafe(body);
  if (obj) {
    const errNode =
      obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
        ? (obj.error as Record<string, unknown>)
        : null;

    const msgCandidate =
      (typeof errNode?.message === "string" && errNode.message) ||
      (typeof obj.message === "string" && obj.message) ||
      (typeof obj.detail === "string" && obj.detail) ||
      (typeof obj.error === "string" && obj.error) ||
      undefined;

    const typeCandidate =
      (typeof errNode?.type === "string" && errNode.type) ||
      (typeof obj.type === "string" && obj.type) ||
      undefined;

    const codeCandidate =
      errNode?.code ?? obj.code ?? errNode?.status ?? obj.status;

    if (typeof codeCandidate === "number" && codeCandidate >= 400 && codeCandidate <= 599) {
      statusCode ??= codeCandidate;
    }

    return {
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(msgCandidate ? { message: msgCandidate.trim() } : {}),
      ...(typeCandidate ? { errorType: typeCandidate.trim() } : {}),
      ...(codeCandidate !== undefined && codeCandidate !== ""
        ? { errorCode: String(codeCandidate).trim() }
        : {}),
    };
  }

  const embeddedStatus = /\b(400|401|402|403|404|413|415|422|429|500|502|503|504)\b/.exec(body);
  if (embeddedStatus) {
    statusCode ??= Number(embeddedStatus[1]);
  }

  return {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(body ? { message: body } : {}),
  };
}

/**
 * Recursively unwrap HTTP status prefixes and nested upstream JSON error payloads
 * into clean diagnostic fields.
 */
export function extractUpstreamErrorInfo(raw: string): {
  statusCode?: number;
  cleanMessage?: string;
  errorType?: string;
  errorCode?: string;
  combinedText: string;
} {
  const fragments: string[] = [raw.trim()];
  let statusCode: number | undefined;
  let errorType: string | undefined;
  let errorCode: string | undefined;
  let cleanMessage: string | undefined;

  let current = raw.trim();
  for (let depth = 0; depth < 3 && current; depth++) {
    const layer = parseSingleErrorLayer(current);
    statusCode ??= layer.statusCode;
    errorType ??= layer.errorType;
    errorCode ??= layer.errorCode;
    if (layer.message) {
      fragments.push(layer.message);
      cleanMessage = layer.message;
      if (layer.message === current) break;
      current = layer.message;
    } else {
      break;
    }
  }

  return {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(cleanMessage ? { cleanMessage } : {}),
    ...(errorType ? { errorType } : {}),
    ...(errorCode ? { errorCode } : {}),
    combinedText: fragments.filter(Boolean).join("\n"),
  };
}

function buildRawDetail(input: FriendlyErrorInput): string | undefined {
  const parts: string[] = [];
  const reason = input.reason?.trim();
  const detail = input.detail?.trim();
  const rawMessage = input.rawMessage?.trim();

  if (reason && !(reason === "model_error" && detail)) {
    parts.push(reason);
  }
  if (detail) {
    parts.push(detail);
  }
  if (rawMessage && rawMessage !== detail) {
    parts.push(rawMessage);
  }

  if (parts.length === 0) return undefined;
  const joined = redactSecrets(parts.join(" · "));
  return joined.length > 2000 ? `${joined.slice(0, 2000)}…` : joined;
}

/** Extract the positive step/turn count from `turn_limit` detail/rawMessage (e.g. `"60 turns"`). */
export function parseTurnLimitStepCount(input: FriendlyErrorInput): number | undefined {
  const candidates = [input.detail, input.rawMessage];
  for (const raw of candidates) {
    const text = raw?.trim();
    if (!text) continue;
    const labeled = /\b(\d+)\s*(?:turns?|steps?|步|轮)\b/i.exec(text) ?? /^(\d+)$/.exec(text);
    if (!labeled) continue;
    const count = Number(labeled[1]);
    if (Number.isSafeInteger(count) && count >= 1 && count <= 100_000) {
      return count;
    }
  }
  return undefined;
}

/**
 * Translate raw Hub / pi-durable / upstream gateway errors into friendly Chinese diagnostics.
 */
export function describeKuloError(input: FriendlyErrorInput): FriendlyErrorDescriptor {
  const reason = input.reason?.trim();
  const detail = input.detail?.trim();
  const rawMessage = input.rawMessage?.trim();
  const modelLabel = input.modelId?.trim();

  if (reason === "aborted" && !detail && !rawMessage) {
    return {
      kind: "user_abort",
      title: "已停止生成",
      hint: "当前回复已手动停止。",
      retryable: true,
      suggestModelSettings: false,
      isUserAbort: true,
    };
  }

  const rawDetail = buildRawDetail(input);
  const sourceText = detail || rawMessage || "";
  const info = extractUpstreamErrorInfo(sourceText);

  if (reason === "turn_limit") {
    const steps = parseTurnLimitStepCount(input);
    return {
      kind: "turn_limit",
      title: "已达到单轮执行步数上限",
      hint: steps !== undefined
        ? `本轮已执行 ${steps} 步，为避免长时间空转已自动暂停。点击「继续生成」即可接着往下执行。`
        : "为避免循环调用，本轮已自动暂停。点击「继续生成」即可接着往下执行。",
      ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: false,
      isUserAbort: false,
    };
  }

  if (
    reason === "interrupted" ||
    reason === "restart_limit" ||
    (reason === "aborted" && Boolean(detail))
  ) {
    return {
      kind: "interrupted",
      title: "回复生成意外中断",
      hint: "运行中断或服务重启导致本轮未完成，点击「重试」即可继续生成。",
      ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: false,
      isUserAbort: false,
    };
  }

  const mainBrainMeta =
    reason === "main_brain_quota"
      ? {
          kind: "quota" as const,
          title: "主脑订阅额度暂时不足",
          fallbackHint: "Antigravity 订阅额度暂时用完，未自动切换付费 API。请稍后重试，或在「模型设置」切换其他模型。",
          retryable: true,
        }
      : reason === "main_brain_offline"
        ? {
            kind: "gateway_unavailable" as const,
            title: "主脑设备当前离线",
            fallbackHint: "当前没有在线的 Antigravity 设备可用，未自动切换付费 API。请检查设备连接，或在「模型设置」切换其他模型。",
            retryable: true,
          }
        : reason === "main_brain_auth"
          ? {
              kind: "auth" as const,
              title: "主脑登录状态已过期",
              fallbackHint: "Antigravity 登录态已过期，请重新登录后重试，或在「模型设置」暂时切换其他模型。",
              retryable: true,
            }
          : reason === "main_brain_isolation"
            ? {
                kind: "forbidden" as const,
                title: "主脑隔离校验未通过",
                fallbackHint: "检测到 Antigravity 运行环境未通过安全隔离校验，已中止启动。请检查本机配置，或在「模型设置」切换其他模型。",
                retryable: false,
              }
            : reason === "main_brain"
              ? {
                  kind: "unknown" as const,
                  title: "主脑未能完成本次回复",
                  fallbackHint: "Antigravity 主脑本次执行意外中断，未自动切换付费 API。请点击「重试」，或在「模型设置」切换其他模型。",
                  retryable: true,
                }
              : undefined;

  if (mainBrainMeta) {
    const guidance = sourceText ? redactSecrets(sourceText) : "";
    const rawCandidate = rawMessage && rawMessage !== detail ? redactSecrets(rawMessage) : undefined;
    const extraRaw = rawCandidate
      ? rawCandidate.length > 2000
        ? `${rawCandidate.slice(0, 2000)}…`
        : rawCandidate
      : undefined;
    return {
      kind: mainBrainMeta.kind,
      title: mainBrainMeta.title,
      hint: guidance || mainBrainMeta.fallbackHint,
      ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
      ...(extraRaw ? { rawDetail: extraRaw } : {}),
      retryable: mainBrainMeta.retryable,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  const haystack = [
    reason ?? "",
    info.combinedText,
    info.errorType ?? "",
    info.errorCode ?? "",
  ]
    .join("\n")
    .toLowerCase();

  if (
    haystack.includes("request was aborted") ||
    haystack.includes("context canceled") ||
    haystack.includes("operation was aborted") ||
    haystack.includes("stream cancelled")
  ) {
    return {
      kind: "interrupted",
      title: "上游模型连接意外中断",
      hint: "模型网关或上游服务在未收到停止指令时中断了本次连接（并非你手动停止）。点击「重试」即可继续生成。",
      ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: false,
      isUserAbort: false,
    };
  }

  const statusCode = info.statusCode;

  if (
    haystack.includes("disabled in this account") ||
    haystack.includes("violation of terms of service") ||
    haystack.includes("account has been disabled") ||
    haystack.includes("account is deactivated") ||
    haystack.includes("auth_unavailable") ||
    haystack.includes("no auth available") ||
    haystack.includes("channel_disabled") ||
    haystack.includes("暂无可用通道") ||
    haystack.includes("无可用渠道") ||
    (info.errorType === "upstream_error" && (statusCode === 403 || statusCode === 503))
  ) {
    return {
      kind: "upstream_disabled",
      title: "上游模型通道当前不可用",
      hint: modelLabel
        ? `网关上游为模型「${modelLabel}」分配的账号或渠道已被停用或暂无可用号池（并非图片或附件上传失败）。请前往「模型设置」切换其他可用模型，或检查网关上游渠道。`
        : "当前模型在网关上游的账号或渠道已被停用或暂无可用号池（并非图片或附件上传失败）。请前往「模型设置」切换其他可用模型，或检查网关上游渠道状态。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (
    statusCode === 401 ||
    haystack.includes("invalid_api_key") ||
    haystack.includes("incorrect api key") ||
    haystack.includes("unauthorized") ||
    haystack.includes("authentication_error") ||
    haystack.includes("api key not valid") ||
    haystack.includes("无效的令牌") ||
    haystack.includes("身份验证失败")
  ) {
    return {
      kind: "auth",
      title: "模型接口鉴权失败",
      hint: "接口密钥（API Key）无效、已过期或未填写。请前往「模型设置」更新密钥后再重试。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (
    statusCode === 402 ||
    haystack.includes("insufficient_quota") ||
    haystack.includes("quota exceeded") ||
    haystack.includes("credit balance") ||
    haystack.includes("billing_not_active") ||
    haystack.includes("subscription_sharing_usage_limit_exceeded") ||
    haystack.includes("subscription_sharing_workplace_individual_usage_limit_exceeded") ||
    haystack.includes("usage_limit_reached") ||
    haystack.includes("gousagelimiterror") ||
    haystack.includes("freeusagelimiterror") ||
    haystack.includes("monthly usage limit reached") ||
    haystack.includes("out of budget") ||
    haystack.includes("specified api usage limits") ||
    info.errorCode === "1308" ||
    /"code"\s*:\s*"?1308(?![0-9])/.test(haystack) ||
    haystack.includes("余额不足") ||
    haystack.includes("额度不足") ||
    haystack.includes("欠费")
  ) {
    return {
      kind: "quota",
      title: "模型额度或账户余额不足",
      hint: "当前网关账户或密钥可用额度已耗尽。请充值、更换密钥，或在「模型设置」中切换其他模型。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (
    reason === "no_model" ||
    statusCode === 404 ||
    haystack.includes("model_not_found") ||
    haystack.includes("model not found") ||
    haystack.includes("unknown model") ||
    haystack.includes("does not exist") ||
    haystack.includes("未找到模型") ||
    haystack.includes("模型不存在")
  ) {
    return {
      kind: "model_not_found",
      title: "未找到当前配置的模型",
      hint: modelLabel
        ? `网关不支持或未开通模型「${modelLabel}」，也可能网关地址填写有误。请在「模型设置」中检测连接并改选可用模型。`
        : "当前网关不支持所选模型名称，或网关地址有误。请在「模型设置」中检测连接并改选可用模型。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  const hasImageContext =
    haystack.includes("image") ||
    haystack.includes("base64") ||
    haystack.includes("data:") ||
    haystack.includes("mime") ||
    haystack.includes("vision") ||
    haystack.includes("multimodal") ||
    haystack.includes("图片") ||
    haystack.includes("图像");

  const isImagePayloadError =
    (statusCode === undefined || statusCode === 400 || statusCode === 413 || statusCode === 415 || statusCode === 422) &&
    (haystack.includes("invalid base64") ||
      haystack.includes("expected a base64-encoded") ||
      haystack.includes("invalid image") ||
      haystack.includes("unsupported image format") ||
      haystack.includes("image is too large") ||
      haystack.includes("could not process image") ||
      haystack.includes("corrupt image") ||
      haystack.includes("malformed image") ||
      (hasImageContext &&
        (haystack.includes("invalid_value") ||
          haystack.includes("could not decode") ||
          haystack.includes("exceeds maximum") ||
          (haystack.includes("exceeds ") && haystack.includes("mb")) ||
          haystack.includes("too large") ||
          haystack.includes("url is not accessible") ||
          haystack.includes("error while downloading") ||
          haystack.includes("failed to download") ||
          haystack.includes("invalid data url") ||
          haystack.includes("not a valid base64") ||
          (haystack.includes("base64") &&
            (haystack.includes("invalid") ||
              haystack.includes("decode") ||
              haystack.includes("malformed") ||
              haystack.includes("corrupt"))))));

  if (isImagePayloadError) {
    return {
      kind: "image_payload_invalid",
      title: "图片数据无效或超出限制",
      hint: "发送给模型的图片数据可能已损坏、格式不受支持或体积超出接口限制（无需切换模型）。请重新读取或压缩图片后再重试。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: false,
      isUserAbort: false,
    };
  }

  if (
    (statusCode === undefined || statusCode === 400 || statusCode === 415 || statusCode === 422) &&
    (haystack.includes("does not support image") ||
      haystack.includes("doesn't support image") ||
      haystack.includes("do not support image") ||
      haystack.includes("does not support vision") ||
      haystack.includes("doesn't support vision") ||
      haystack.includes("does not support multimodal") ||
      haystack.includes("image input is not supported") ||
      haystack.includes("image inputs are not supported") ||
      haystack.includes("images are not supported") ||
      haystack.includes("image_url is not supported") ||
      haystack.includes("image_url is only supported") ||
      haystack.includes("vision is not supported") ||
      haystack.includes("multimodal is not supported") ||
      haystack.includes("multimodal input is not supported") ||
      haystack.includes("not a vision model") ||
      haystack.includes("not a multimodal model") ||
      haystack.includes("not multimodal") ||
      haystack.includes("no vision support") ||
      haystack.includes("no endpoints found that support image") ||
      haystack.includes("cannot process image") ||
      haystack.includes("cannot read image") ||
      haystack.includes("unknown variant `image_url`") ||
      (haystack.includes("unsupported content type") && haystack.includes("image")) ||
      (haystack.includes("only supported by certain models") && hasImageContext) ||
      /\b(?:image_url|image\s+inputs?|images|vision|multimodal)\b[^.\n]{0,40}\b(?:not\s+supported|unsupported)\b/.test(haystack) ||
      haystack.includes("不支持图片") ||
      haystack.includes("不支持图像") ||
      haystack.includes("不支持视觉") ||
      haystack.includes("不支持多模态"))
  ) {
    return {
      kind: "multimodal_unsupported",
      title: "当前模型不支持图片理解",
      hint: "所选模型无法处理图片输入。请在「模型设置」中切换支持视觉理解的多模态模型后再重试。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (
    statusCode === 413 ||
    haystack.includes("context_length_exceeded") ||
    haystack.includes("maximum context length") ||
    haystack.includes("prompt is too long") ||
    haystack.includes("too many tokens") ||
    haystack.includes("上下文过长") ||
    haystack.includes("超出最大长度")
  ) {
    return {
      kind: "context_overflow",
      title: "对话内容超出模型上下文上限",
      hint: "当前话题累计消息或附件体积超出了模型窗口限制。建议新建一个话题继续提问，或切换长上下文模型。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: false,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (
    statusCode === 403 ||
    haystack.includes("forbidden") ||
    haystack.includes("permission_denied") ||
    haystack.includes("access denied") ||
    haystack.includes("无权访问")
  ) {
    return {
      kind: "forbidden",
      title: "模型服务拒绝了本次请求",
      hint: "网关或上游权限策略拦截了本次请求（例如当前密钥无该模型权限或触发风控）。可尝试在「模型设置」切换模型或检查网关权限。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (
    statusCode === 429 ||
    haystack.includes("rate_limit") ||
    haystack.includes("rate limit") ||
    haystack.includes("too many requests") ||
    haystack.includes("请求过于频繁") ||
    haystack.includes("并发超限")
  ) {
    return {
      kind: "rate_limit",
      title: "模型请求过于频繁",
      hint: "当前模型通道触发了速率或并发限制，稍等片刻后点击「重试」即可恢复。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: false,
      isUserAbort: false,
    };
  }

  if (
    (statusCode !== undefined && statusCode >= 500) ||
    haystack.includes("fetch failed") ||
    haystack.includes("econnrefused") ||
    haystack.includes("enotfound") ||
    haystack.includes("etimedout") ||
    haystack.includes("econnreset") ||
    haystack.includes("socket hang up") ||
    haystack.includes("timed out") ||
    haystack.includes("timeout") ||
    haystack.includes("bad gateway") ||
    haystack.includes("service unavailable") ||
    haystack.includes("gateway timeout")
  ) {
    return {
      kind: "gateway_unavailable",
      title: "模型网关连接异常或响应超时",
      hint: "无法稳定连接到模型网关或上游响应超时。请稍后点击「重试」，若持续出现请前往「模型设置」检查网关地址与网络。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  if (reason === "model_error" || statusCode !== undefined) {
    return {
      kind: "unknown",
      title: "模型服务暂时未能完成回复",
      hint: "调用模型接口时返回异常响应。可点击「重试」再试一次，或展开下方诊断信息排查网关与模型配置。",
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      retryable: true,
      suggestModelSettings: true,
      isUserAbort: false,
    };
  }

  const clean = info.cleanMessage ? redactSecrets(info.cleanMessage) : "";
  return {
    kind: "unknown",
    title: "操作未能完成",
    hint:
      clean && clean.length <= 180
        ? clean
        : "请求处理过程中遇到异常，请稍后重试。",
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(rawDetail && rawDetail !== clean ? { rawDetail } : {}),
    retryable: false,
    suggestModelSettings: false,
    isUserAbort: false,
  };
}
