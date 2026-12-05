import { redactSensitiveText } from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";

export type MainBrainErrorCategory =
  | "quota_exhausted"
  | "offline"
  | "auth_expired"
  | "isolation_failed"
  | "runtime_error";

export type MainBrainFailureReason =
  | "main_brain_quota"
  | "main_brain_offline"
  | "main_brain_auth"
  | "main_brain_isolation"
  | "main_brain";

export function mainBrainErrorReason(category: MainBrainErrorCategory): MainBrainFailureReason {
  switch (category) {
    case "quota_exhausted":
      return "main_brain_quota";
    case "offline":
      return "main_brain_offline";
    case "auth_expired":
      return "main_brain_auth";
    case "isolation_failed":
      return "main_brain_isolation";
    case "runtime_error":
    default:
      return "main_brain";
  }
}

export interface MainBrainFallbackAlternatives {
  otherOnlineAntigravityDevices: string[];
  otherExternalClients: string[];
  apiProviderLabel?: string;
}

export interface MainBrainFallbackInput {
  error: unknown;
  userMessage: string;
  language?: string;
  ambientModel?: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  alternatives: MainBrainFallbackAlternatives;
  redact?: (text: string) => string;
  signal?: AbortSignal;
}

export interface MainBrainFallbackResult {
  category: MainBrainErrorCategory;
  reason: MainBrainFailureReason;
  message: string;
  usedLocalModel: boolean;
}

export function classifyMainBrainError(error: unknown): MainBrainErrorCategory {
  const code =
    error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  const raw = `${code} ${error instanceof Error ? error.message : String(error ?? "")}`.toLowerCase();

  if (raw.includes("main_brain_isolation_failed") || raw.includes("isolation")) {
    return "isolation_failed";
  }
  if (
    raw.includes("-32000") ||
    raw.includes("unauthenticated") ||
    raw.includes("not logged in") ||
    raw.includes("not authenticated") ||
    raw.includes("auth_required") ||
    raw.includes("login") ||
    raw.includes("oauth") ||
    raw.includes("401")
  ) {
    return "auth_expired";
  }
  if (
    raw.includes("quota") ||
    raw.includes("rate limit") ||
    raw.includes("rate_limit") ||
    raw.includes("resource_exhausted") ||
    raw.includes("429") ||
    raw.includes("exhausted") ||
    raw.includes("限流") ||
    raw.includes("配额")
  ) {
    return "quota_exhausted";
  }
  if (
    raw.includes("no_online_antigravity") ||
    raw.includes("offline") ||
    raw.includes("not connected") ||
    raw.includes("unavailable") ||
    raw.includes("econnrefused") ||
    raw.includes("离线") ||
    raw.includes("未连接")
  ) {
    return "offline";
  }
  return "runtime_error";
}

function isEnglishLanguage(language?: string): boolean {
  return language?.trim().toLowerCase().startsWith("en") ?? false;
}

function summarizeAlternatives(alt: MainBrainFallbackAlternatives, isEn: boolean): string {
  const parts: string[] = [];
  if (alt.otherOnlineAntigravityDevices.length > 0) {
    parts.push(
      isEn
        ? `Other online Antigravity devices: ${alt.otherOnlineAntigravityDevices.join(", ")}`
        : `其他在线 Antigravity 节点：${alt.otherOnlineAntigravityDevices.join("、")}`,
    );
  }
  if (alt.otherExternalClients.length > 0) {
    parts.push(
      isEn
        ? `Connected external clients: ${alt.otherExternalClients.slice(0, 4).join(", ")}`
        : `已连接外部客户端：${alt.otherExternalClients.slice(0, 4).join("、")}`,
    );
  }
  if (alt.apiProviderLabel?.trim()) {
    parts.push(
      isEn
        ? `Configured API provider: ${alt.apiProviderLabel.trim()}`
        : `已配置 API 供应商：${alt.apiProviderLabel.trim()}`,
    );
  }
  return parts.join(isEn ? "; " : "；");
}

const CATEGORY_REASON_ZH: Record<MainBrainErrorCategory, string> = {
  quota_exhausted: "Antigravity 当前订阅配额已满或触发限流",
  offline: "当前没有在线的 Antigravity 节点可用",
  auth_expired: "Antigravity 登录态已过期，需要重新登录",
  isolation_failed: "Antigravity 主脑安全隔离检查未通过，已自动拦截启动",
  runtime_error: "Antigravity 主脑本次执行意外中断",
};

const CATEGORY_REASON_EN: Record<MainBrainErrorCategory, string> = {
  quota_exhausted: "Antigravity subscription quota is temporarily exhausted or rate-limited",
  offline: "No online Antigravity device is currently available",
  auth_expired: "Antigravity sign-in session expired and needs re-authentication",
  isolation_failed: "Antigravity main-brain isolation check failed and startup was blocked",
  runtime_error: "Antigravity main-brain execution was interrupted unexpectedly",
};

export function fixedMainBrainFallbackMessage(
  category: MainBrainErrorCategory,
  alternativesSummary?: string,
  language?: string,
): string {
  const isEn = isEnglishLanguage(language);
  if (isEn) {
    const altSuffix = alternativesSummary ? ` Available alternatives: ${alternativesSummary}.` : "";
    switch (category) {
      case "quota_exhausted":
        return `Antigravity's subscription quota is temporarily exhausted, and I did not automatically switch to your paid API.${altSuffix} Wait for quota to refresh, or switch to another model in Settings → Models.`;
      case "offline":
        return `No online Antigravity device is currently available for main chat, and I did not automatically switch to your paid API.${altSuffix} Check your device connection, or switch to another model in Settings → Models.`;
      case "auth_expired":
        return `Your Antigravity sign-in session has expired. Sign in again on that computer (agy acp --login) and retry.${altSuffix} You can also switch to another model in Settings → Models in the meantime.`;
      case "isolation_failed":
        return `For safety, Antigravity main-brain startup was blocked because its runtime environment did not pass isolation checks. Check your local Antigravity version or configuration, or temporarily switch to another model in Settings → Models.`;
      case "runtime_error":
      default:
        return `The Antigravity main-brain connection was interrupted unexpectedly, and I did not switch to a paid API.${altSuffix} You can retry directly, or switch to another model in Settings → Models.`;
    }
  }
  const altSuffix = alternativesSummary ? ` 当前可用备选：${alternativesSummary}。` : "";
  switch (category) {
    case "quota_exhausted":
      return `刚才 Antigravity 的订阅额度暂时用完了，我不会自动切去消耗你的付费 API。${altSuffix}你可以稍等额度刷新，或在「设置 → 模型」手动切回其他模型继续。`;
    case "offline":
      return `目前没有在线的 Antigravity 设备可以响应主对话，我不会自动切去消耗你的付费 API。${altSuffix}请检查设备连接状态，或在「设置 → 模型」切回其他模型。`;
    case "auth_expired":
      return `Antigravity 的账号登录态已过期，请在对应电脑重新执行登录（agy acp --login）后再试。${altSuffix}在此期间你也可以在「设置 → 模型」手动切回其他模型。`;
    case "isolation_failed":
      return `出于安全考虑，检测到 Antigravity 主脑运行环境未通过隔离校验，本次已中止启动。请检查本机 Antigravity 版本或配置，或在「设置 → 模型」暂时切回其他模型。`;
    case "runtime_error":
    default:
      return `刚才 Antigravity 主脑连接意外中断了，没有自动扣费切走。${altSuffix}你可以直接重试，或在「设置 → 模型」切换其他模型。`;
  }
}

/**
 * Generates a natural user-facing fallback explanation when ACP main-brain fails.
 * Strictly NEVER touches paid cloud APIs: only invokes local-managed oMLX/Ollama when running.
 */
export async function generateMainBrainFallback(
  input: MainBrainFallbackInput,
): Promise<MainBrainFallbackResult> {
  const category = classifyMainBrainError(input.error);
  const reason = mainBrainErrorReason(category);
  const isEn = isEnglishLanguage(input.language);
  const altSummary = summarizeAlternatives(input.alternatives, isEn);
  const redact = (value: string) => redactSensitiveText(input.redact?.(value) ?? value);

  if (input.ambientModel) {
    try {
      const status = await input.ambientModel.status();
      if (status.mode === "local-managed" && status.running) {
        const systemPrompt = isEn
          ? [
              "You are personal assistant Kulo. The main conversation engine Antigravity just hit an error; never pretend the user's request succeeded and never fabricate facts.",
              "Reply to the user in 2 to 3 natural, calm, concise English sentences: 1) explain what happened without stack traces or internal jargon; 2) reassure them that you did not spend their paid API quota automatically; 3) give a clear next step using the provided alternatives.",
              "Output plain English text only, with no JSON or Markdown headings.",
            ].join("\n")
          : [
              "你是私人助理 Kulo。主对话引擎 Antigravity 刚才遇到异常，但你绝不能假装已完成用户任务，也绝不能编造事实。",
              "请用 2 到 3 句自然、温和、简洁的中文回复用户：1) 说明发生了什么（不出现代码堆栈或内部术语）；2) 强调没有擅自切去消耗付费 API；3) 结合提供的备选方案给出清晰的下一步建议。",
              "只输出给用户的纯中文回复，不要输出 JSON 或 Markdown 标题。",
            ].join("\n");
        const userContent = isEn
          ? [
              `Failure reason: ${CATEGORY_REASON_EN[category]}`,
              `User's message: ${redact(input.userMessage).slice(0, 400)}`,
              `Available alternatives: ${altSummary || "No other online alternatives; retry later or switch models in Settings → Models"}`,
            ].join("\n")
          : [
              `故障类型：${CATEGORY_REASON_ZH[category]}`,
              `用户刚才发的消息：${redact(input.userMessage).slice(0, 400)}`,
              `可用备选通道：${altSummary || "暂无其他在线替代通道，可稍后重试或在设置→模型切换"}`,
            ].join("\n");
        const reply = await input.ambientModel.completeDedicatedBackgroundJson({
          systemPrompt,
          userContent,
          maxTokens: 320,
          signal: input.signal,
          localOnly: true,
        });
        const clean = reply ? redact(reply).trim() : "";
        if (clean) {
          return { category, reason, message: clean.slice(0, 1200), usedLocalModel: true };
        }
      }
    } catch {
      // Fall through cleanly to deterministic localized guidance.
    }
  }

  return {
    category,
    reason,
    message: redact(fixedMainBrainFallbackMessage(category, altSummary, input.language)),
    usedLocalModel: false,
  };
}
