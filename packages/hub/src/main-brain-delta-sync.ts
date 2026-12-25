import { readWorkspaceAuthor, WORKSPACE_REPLY } from "./workspace-context.js";
import { createHash } from "node:crypto";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import {
  EXTERNAL_CLIENT_KIND_LABELS, externalClientDisplayName, isMainBrainProviderId, isVisionImageMime,
  addExternalAgentTokenUsage, isExternalAccountRef, isExternalAgentTokenUsage, mainBrainProviderId,
  normalizeExternalAudioMimeType, redactSensitiveText, type ExternalAgentTokenUsage,
  type ChatAttachment, type ChatReplyReference, type EnvNodeDescriptor,
  type ExternalAgentBinding, type ExternalAgentInputAttachment, type ExternalAgentKind, type ExternalAgentRun,
  type ExternalClientConnection, type LiveStreamState, type MainBrainInstructionDeliveryState,
} from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { isRealUserEntry, marksPrivateHealthTurn, privateEntryIds, stripVoiceDelegationScaffolding } from "./builtin-memory-entries.js";
export { stripVoiceDelegationScaffolding };
import { chatReceiptData, chatRoutingData, type ChatMessageSource } from "./chat-submissions.js";
import { compact, isRecord } from "./core/validation.js";
import {
  attachCommittedIdentityStateMeta, buildMainBrainBindingDelta, buildMainBrainIdentityDelta,
  buildMainBrainSessionSeed, buildMainBrainStaticPrompt, buildMainBrainSurgicalIdentityDelta,
  captureMainBrainIdentitySnapshot, clearMainBrainIdentitySnapshotCaches, estimateMainBrainSkillIndexChars,
  formatMainBrainMessageHeader, INLINE_CONTEXT_DELTA_WRAPPER_CHARS, recordPendingProgressiveSyncCursor,
  recordPlannedIdentitySnapshot, resolveIdentityBaselineState, usesOutOfBandStaticSoulChannel,
  verifyMainBrainTurnIdentityDelivery,
  type MainBrainPromptContext, type RenderedIdentityDocBlock,
} from "./prompts/main-brain-acp.js";
export { clearMainBrainIdentitySnapshotCaches, estimateMainBrainSkillIndexChars, usesOutOfBandStaticSoulChannel };
import { CoordinatorEventEntry } from "./state.js";
import { buildLiveToolActionMeta, normalizeToolActionName } from "./tool-surface.js";
import { TurnAbortedEntry, formatTurnAbortedModelContent } from "./turn-aborted.js";
import { extractPublicationPlainText, wakeConsumptionRef } from "./proactive-delivery.js";
import { ContentPublicationEntry, KuloUserEntry } from "./ui-cards.js";
import {
  MAX_INLINE_TEXT_BYTES, MAX_INLINE_TEXT_CHARS, parseUserEntryContent,
  type KuloUploadStore, type StoredUploadRecord,
} from "./uploads.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

// --- Local-Managed Ambient Fallback (never calls paid cloud APIs) ---

export type MainBrainErrorCategory = "quota_exhausted" | "offline" | "auth_expired" | "credential_refresh_failed" | "isolation_failed" | "model_unavailable" | "runtime_error";
export type MainBrainFailureReason = "main_brain_quota" | "main_brain_offline" | "main_brain_auth" | "main_brain_credential_refresh" | "main_brain_isolation" | "main_brain_model" | "main_brain";
export interface MainBrainFallbackAlternatives {
  otherOnlineAntigravityDevices: string[]; otherOnlineSameKindDevices?: string[];
  otherExternalClients: string[]; apiProviderLabel?: string;
}
export interface MainBrainFallbackInput {
  error: unknown; userMessage: string; language?: string; clientKind?: ExternalAgentKind;
  ambientModel?: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  alternatives: MainBrainFallbackAlternatives; redact?: (t: string) => string; signal?: AbortSignal;
}
export interface MainBrainFallbackResult {
  category: MainBrainErrorCategory; reason: MainBrainFailureReason; message: string; usedLocalModel: boolean;
}

/** An ACP end_turn can follow a denied operation, even after earlier tools took effect. */
export class EmptyMainBrainResponse extends Error {
  readonly blocked: boolean;
  constructor(events: readonly { type: string; text: string }[]) {
    const blocked = events.some(e => e.type === "state" && e.text.startsWith("Blocked main-brain permission ("));
    super(blocked ? "Main brain turn ended without text after a denied operation" : "Main brain turn completed without a text response");
    this.blocked = blocked;
  }
}

/** A verified acceptance is progress only. Never infer completion from an empty ACP turn. */
export function backgroundDispatchReceipt(events: ExternalAgentRun["events"], language: string | undefined,
  dispatchedInput?: number, latestInput?: number): string {
  const empty = new EmptyMainBrainResponse(events);
  if (empty.blocked || dispatchedInput === undefined || dispatchedInput !== latestInput) throw empty;
  return isEnLang(language) ? "Kulo accepted the background task. The result is still pending." : "后台已接收任务，结果待确认。";
}

const REASON_MAP: Record<MainBrainErrorCategory, MainBrainFailureReason> = {
  quota_exhausted: "main_brain_quota", offline: "main_brain_offline", auth_expired: "main_brain_auth",
  credential_refresh_failed: "main_brain_credential_refresh", isolation_failed: "main_brain_isolation",
  model_unavailable: "main_brain_model", runtime_error: "main_brain",
};
const ERROR_RULES: ReadonlyArray<readonly [MainBrainErrorCategory, readonly string[]]> = [
  ["isolation_failed", ["main_brain_isolation_failed", "isolation"]],
  ["credential_refresh_failed", ["hermes_credential_refresh_failed", "pi_credential_refresh_failed", "desktop_config_unavailable", "google_refresh_transient"]],
  ["auth_expired", ["-32000", "unauthenticated", "not logged in", "not authenticated", "auth_required", "login", "oauth", "401"]],
  ["quota_exhausted", ["quota", "rate limit", "rate_limit", "resource_exhausted", "429", "exhausted", "限流", "配额"]],
  ["model_unavailable", ["not advertised", "model_resolution_failed", "model_not_found", "model not found", "unknown model", "unsupported model", "未声明", "模型不可用"]],
  ["offline", ["no_online_antigravity", "offline", "not connected", "unavailable", "econnrefused", "离线", "未连接"]],
];

type Copy = readonly [zh: string, en: string, zhLead: string, enLead: string, zhNext: string, enNext: string, noAlt?: boolean];
const ZH_NO_API = "我不会自动切去消耗你的付费 API。", EN_NO_API = ", and I did not automatically switch to your paid API.";
const ZH_SW = "或在「设置 → 模型」切换。", EN_SW = "or switch models in Settings → Models.";

function brandLabel(clientKind: ExternalAgentKind | undefined, en: boolean): string {
  return clientKind ? (EXTERNAL_CLIENT_KIND_LABELS[clientKind] ?? clientKind) : (en ? "Main Brain" : "主脑");
}

function fallbackCopy(category: MainBrainErrorCategory, clientKind?: ExternalAgentKind): Copy {
  const zhBrand = brandLabel(clientKind, false), enBrand = brandLabel(clientKind, true);
  const authZh = clientKind === "antigravity"
    ? `${zhBrand} 登录态已过期，请执行 agy acp --login 后重试。`
    : clientKind === "pi"
      ? `${zhBrand} 登录态已过期，请执行 pi auth login google-ai-ultra（或在 pi 中运行 /login）后重试。`
      : `${zhBrand} 登录态已过期，请检查登录状态后重试。`;
  const authEn = clientKind === "antigravity"
    ? `${enBrand} sign-in expired. Run agy acp --login and retry.`
    : clientKind === "pi"
      ? `${enBrand} sign-in expired. Run pi auth login google-ai-ultra (or /login in pi) and retry.`
      : `${enBrand} sign-in expired. Check authentication and retry.`;
  switch (category) {
    case "quota_exhausted":
      return [
        `${zhBrand} 订阅配额已满`, `${enBrand} quota exhausted`,
        `${zhBrand} 额度用完，${ZH_NO_API}`, `${enBrand}'s subscription quota is temporarily exhausted${EN_NO_API}`,
        `请稍等刷新，${ZH_SW}`, ` Wait for refresh, ${EN_SW}`,
      ];
    case "offline":
      return [
        `无在线 ${zhBrand} 节点`, `No online ${enBrand} device`,
        `没有在线的 ${zhBrand} 设备，${ZH_NO_API}`, `No online ${enBrand} device is available${EN_NO_API}`,
        `请检查连接，${ZH_SW}`, ` Check connection, ${EN_SW}`,
      ];
    case "auth_expired":
      return [
        `${zhBrand} 登录已过期`, `${enBrand} sign-in expired`,
        authZh, authEn,
        `期间可${ZH_SW}`, ` You can also ${EN_SW}`,
      ];
    case "credential_refresh_failed":
      return [
        `${zhBrand} 凭据刷新失败`, `${enBrand} credential refresh failed`,
        `${zhBrand} 刷新当前模型供应商的登录授权失败或超时，${ZH_NO_API}`, `${enBrand} failed or timed out while refreshing credentials for the selected provider${EN_NO_API}`,
        `请检查网络与代理规则后稍等 1 分钟重试，${ZH_SW}`, ` Check network/proxy rules and retry in a minute, ${EN_SW}`,
      ];
    case "isolation_failed":
      return [
        `${zhBrand} 未通过隔离校验`, `${enBrand} isolation check failed`,
        `${zhBrand} 主脑未通过隔离校验，已中止启动。`, `${enBrand} startup blocked by safety isolation checks.`,
        `请检查配置，${ZH_SW}`, ` Check config, ${EN_SW}`, true,
      ];
    case "model_unavailable":
      return [
        `${zhBrand} 当前模型不可用`, `${enBrand} model unavailable`,
        `${zhBrand} 未能识别当前选中的模型，${ZH_NO_API}`, `${enBrand} does not advertise the selected model${EN_NO_API}`,
        `请刷新客户端模型列表，${ZH_SW}`, ` Refresh the client model list, ${EN_SW}`,
      ];
    default:
      return [
        `${zhBrand} 主脑执行中断`, `${enBrand} execution interrupted`,
        `${zhBrand} 主脑连接中断，${ZH_NO_API}`, `${enBrand} connection was interrupted${EN_NO_API}`,
        `可重试，${ZH_SW}`, ` Retry ${EN_SW}`,
      ];
  }
}

function classifyError(error: unknown): MainBrainErrorCategory {
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const raw = `${code} ${error instanceof Error ? error.message : String(error ?? "")}`.toLowerCase();
  return ERROR_RULES.find(([, needles]) => needles.some((n) => raw.includes(n)))?.[0] ?? "runtime_error";
}

const NON_SESSION_MISSING_RE = /\b(?:model[_\s-]*not[_\s-]*found|model_resolution_failed|executable\b.*not\s+found|file\b.*not\s+found|directory\b.*not\s+found|command\b.*not\s+found|tool\b.*not\s+found|run\s+not\s+found)\b/i;
const STALE_SESSION_RE = /\b(?:session[_\s-]*not[_\s-]*found|unknown[_\s-]*session|invalid[_\s-]*session|no[_\s-]*such[_\s-]*session|session\b[^\n]{0,40}\b(?:expired|missing|does not exist|not found)|does not support native session resume)\b/i;
const BARE_NOT_FOUND_CODE_RE = /(?:^|[:\s(])not_found(?=$|[\s),.!])/;

/** Returns true when a pre-submission session/resume error indicates the persisted session no longer exists. */
export function isStaleMainBrainSessionError(error: unknown): boolean {
  const raw = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (!raw || NON_SESSION_MISSING_RE.test(raw)) return false;
  return STALE_SESSION_RE.test(raw) || BARE_NOT_FOUND_CODE_RE.test(raw);
}
const isEnLang = (lang?: string) => lang?.trim().toLowerCase().startsWith("en") ?? false;

function summarizeAlts(alt: MainBrainFallbackAlternatives, en: boolean, clientKind?: ExternalAgentKind): string {
  const sep = en ? ", " : "、", out: string[] = [];
  if (alt.otherOnlineSameKindDevices?.length) {
    const b = brandLabel(clientKind, en);
    out.push(`${en ? `Other online ${b} devices: ` : `其他在线 ${b} 节点：`}${alt.otherOnlineSameKindDevices.join(sep)}`);
  } else if (alt.otherOnlineAntigravityDevices.length) {
    out.push(`${en ? "Other online Antigravity devices: " : "其他在线 Antigravity 节点："}${alt.otherOnlineAntigravityDevices.join(sep)}`);
  }
  if (alt.otherExternalClients.length) out.push(`${en ? "Connected external clients: " : "已连接外部客户端："}${alt.otherExternalClients.slice(0, 4).join(sep)}`);
  if (alt.apiProviderLabel?.trim()) out.push(`${en ? "Configured API provider: " : "已配置 API 供应商："}${alt.apiProviderLabel.trim()}`);
  return out.join(en ? "; " : "；");
}

export function fixedMainBrainFallbackMessage(
  category: MainBrainErrorCategory, altSummary?: string, language?: string, clientKind?: ExternalAgentKind,
): string {
  const en = isEnLang(language), c = fallbackCopy(category, clientKind);
  const alt = !c[6] && altSummary ? (en ? ` Available alternatives: ${altSummary}.` : ` 可用备选：${altSummary}。`) : "";
  return en ? `${c[3]}${alt}${c[5]}` : `${c[2]}${alt}${c[4]}`;
}

export async function generateMainBrainFallback(input: MainBrainFallbackInput): Promise<MainBrainFallbackResult> {
  const category = classifyError(input.error), reason = REASON_MAP[category] ?? "main_brain";
  if (input.error instanceof EmptyMainBrainResponse) {
    const en = isEnLang(input.language), brand = brandLabel(input.clientKind, en);
    const message = en
      ? (input.error.blocked ? `Kulo blocked a tool request and ${brand} stopped without replying.` : `${brand} ended this turn without replying.`)
        + " Check for completed actions before retrying."
      : (input.error.blocked ? `Kulo 拦截了一次工具请求，${brand} 随后停止，未返回答复。` : `${brand} 结束了本轮对话，没有返回答复。`)
        + "重试前请先检查已执行的操作，以免重复。";
    return { category, reason, message, usedLocalModel: false };
  }
  if (input.clientKind === "codex" && input.error instanceof Error && input.error.message === "codex_dispatch_approval_required") {
    const message = isEnLang(input.language)
      ? "Codex requires approval to delegate this task. The current session cannot request it, so the task was not sent."
      : "Codex 交办这项任务需要审批，当前会话无法申请审批。任务未发出。";
    return { category, reason, message, usedLocalModel: false };
  }
  const en = isEnLang(input.language), altSummary = summarizeAlts(input.alternatives, en, input.clientKind);
  const redact = (v: string) => redactSensitiveText(input.redact?.(v) ?? v), c = fallbackCopy(category, input.clientKind);
  const brand = brandLabel(input.clientKind, en);

  if (input.ambientModel) {
    try {
      const st = await input.ambientModel.status();
      if (st.mode === "local-managed" && st.running) {
        const reply = await input.ambientModel.completeDedicatedBackgroundJson({
          systemPrompt: en
            ? `You are Kulo. ${brand} failed; never fabricate results. Give 2-3 calm sentences explaining why (no stack traces), noting no paid API was used, and next steps. Output plain English text only.`
            : `你是 Kulo。${brand} 异常，勿编造结果。用 2-3 句简明中文说明原因、强调未消耗付费 API 并给建议。`,
          userContent: `${en ? "Failure" : "故障"}: ${en ? c[1] : c[0]}\n${en ? "Message" : "消息"}: ${redact(input.userMessage).slice(0, 400)}\n${en ? "Alternatives" : "备选"}: ${altSummary || (en ? "Settings → Models" : "设置 → 模型")}`,
          maxTokens: 320, signal: input.signal, localOnly: true,
        });
        const clean = reply ? redact(reply).trim() : "";
        if (clean) return { category, reason, message: clean.slice(0, 1200), usedLocalModel: true };
      }
    } catch { /* fallback to deterministic copy */ }
  }
  return { category, reason, message: redact(fixedMainBrainFallbackMessage(category, altSummary, input.language, input.clientKind)), usedLocalModel: false };
}

// --- Attachment Prompt Context & Inline Image Selection ---

const MAX_IMG = 4, MAX_IMG_FILE = 3 * 1024 * 1024, MAX_IMG_TOTAL = 4 * 1024 * 1024;
const MAX_ATT_CHARS = 36_000, DELTA_MAX_CHARS = 24_000, RESET_DELTA_MAX_CHARS = 8_000, RESET_DELTA_MAX_ENTRIES = 12, ATT_PREFIX = "<!--kulo-attachment-context-->";
const TEXT_MIMES = new Set([
  "application/json", "application/ld+json", "application/xml", "application/javascript",
  "application/typescript", "application/x-ndjson", "application/yaml", "application/x-yaml", "application/toml", "image/svg+xml",
]);
export type MainBrainUploadReader = Pick<KuloUploadStore, "getUpload" | "readUploadBytes">;
type AttDesc = Pick<StoredUploadRecord, "id" | "name" | "kind" | "mimeType" | "size" | "width" | "height" | "duration" | "recordedDuration" | "presentation" | "transcript" | "internalOnly">;

const fmtBytes = (b: number) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
const escAttr = (v: string) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const clipText = (t: string, lim: number, dots = "...") => t.length <= lim ? t : `${t.slice(0, lim)}\n${dots} [truncated]`;
const isTextSnippet = (mime: string, buf: Buffer) => {
  if (!buf.byteLength || buf.byteLength > MAX_INLINE_TEXT_BYTES) return false;
  const base = mime.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  return (base.startsWith("text/") || TEXT_MIMES.has(base)) && !buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
};

export function selectMainBrainInlineAudioIds(uploads: Pick<KuloUploadStore, "getUpload">, attachmentIds: readonly string[]) {
  const eligibleIds: string[] = [], skipReasons = new Map<string, string>(), seen = new Set<string>();
  let total = 0;
  for (const id of attachmentIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "audio") continue;
    const { mimeType, size } = loaded.record;
    const reason = !normalizeExternalAudioMimeType(mimeType) ? `格式 ${mimeType} 不支持原生音频输入`
      : eligibleIds.length >= 2 ? "超过单轮最多 2 个原生音频上限"
      : size > 15 * 1024 * 1024 ? "单文件超过 15 MiB 原生音频上限"
      : total + size > 20 * 1024 * 1024 ? "总音频体积超过 20 MiB 上限" : undefined;
    if (reason) { skipReasons.set(id, reason); continue; }
    total += size; eligibleIds.push(id);
  }
  return { eligibleIds, skipReasons };
}

export function selectMainBrainInlineImageIds(uploads: Pick<KuloUploadStore, "getUpload">, attachmentIds: readonly string[]) {
  const eligibleIds: string[] = [], skipReasons = new Map<string, string>(), seen = new Set<string>();
  let total = 0;
  for (const id of attachmentIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "image") continue;
    const { mimeType, size } = loaded.record;
    const reason = !isVisionImageMime(mimeType) ? `格式 ${mimeType} 不支持内联视觉`
      : eligibleIds.length >= MAX_IMG ? `超过单轮最多 ${MAX_IMG} 张内联图片上限`
      : size > MAX_IMG_FILE ? "单张图片超过 3 MiB 内联上限"
      : total + size > MAX_IMG_TOTAL ? "总图片体积超过 4 MiB 内联上限" : undefined;
    if (reason) { skipReasons.set(id, reason); continue; }
    total += size; eligibleIds.push(id);
  }
  return { eligibleIds, skipReasons };
}

function extractInlineSnippets(content: UserMessage["content"] | undefined) {
  const files = new Map<string, string>(), audios: string[] = [];
  if (!Array.isArray(content)) return { files, audios };
  for (const b of content) {
    if (!b || b.type !== "text" || typeof b.text !== "string" || !b.text.startsWith(ATT_PREFIX)) continue;
    for (const m of b.text.matchAll(/<file_content name="([^"]+)">\n([\s\S]*?)\n<\/file_content>/g)) {
      const name = m[1]?.replaceAll('\\"', '"');
      if (name && m[2] !== undefined && !files.has(name)) files.set(name, m[2]);
    }
    for (const m of b.text.matchAll(/<audio_transcript>\n([\s\S]*?)\n<\/audio_transcript>/g)) if (m[1]?.trim()) audios.push(m[1].trim());
  }
  return { files, audios };
}

export function buildMainBrainAttachmentPromptContext(opts: {
  uploads?: MainBrainUploadReader; attachmentIds?: readonly string[]; fallbackAttachments?: readonly ChatAttachment[];
  modelContent?: UserMessage["content"]; materializedImageIds?: ReadonlySet<string>;
  materializedAttachments?: readonly ExternalAgentInputAttachment[]; redact?: (t: string) => string;
}): string {
  const redact = opts.redact ?? ((t: string) => t), mat = opts.materializedImageIds;
  const matAudioIds = new Set<string>(), matVideoIds = new Set<string>(), videoFrameLabels = new Map<string, string[]>(), videoHasAudio = new Set<string>();
  for (const ma of opts.materializedAttachments ?? []) {
    if (!ma.id) continue;
    const mime = ma.mimeType.toLowerCase();
    const frameMatch = /^([^:]+):frame:(.+)$/.exec(ma.id);
    if (frameMatch && mime.startsWith("image/")) {
      const list = videoFrameLabels.get(frameMatch[1]!) ?? [];
      list.push(frameMatch[2]!);
      videoFrameLabels.set(frameMatch[1]!, list);
    } else if (ma.id.endsWith(":audio") && mime.startsWith("audio/")) {
      videoHasAudio.add(ma.id.slice(0, -6));
    } else if (mime.startsWith("audio/")) {
      matAudioIds.add(ma.id);
    } else if (mime.startsWith("video/")) {
      matVideoIds.add(ma.id);
    }
  }
  const fbMap = new Map<string, ChatAttachment>(), ids: string[] = [], seen = new Set<string>();
  const addId = (id: unknown) => { if (typeof id === "string" && id.trim() && !seen.has(id)) { seen.add(id); ids.push(id); } };
  for (const id of opts.attachmentIds ?? []) addId(id);
  for (const att of opts.fallbackAttachments ?? []) if (att?.id) { fbMap.set(att.id, fbMap.get(att.id) ?? att); addId(att.id); }
  if (!ids.length) return "";

  const fbSnip = extractInlineSnippets(opts.modelContent), lines: string[] = [];
  let audioIdx = 0, budget = MAX_ATT_CHARS;
  const imgSkips = opts.uploads && mat !== undefined ? selectMainBrainInlineImageIds(opts.uploads, ids).skipReasons : undefined;

  const readInline = (loaded: ReturnType<MainBrainUploadReader["getUpload"]>, rec: AttDesc) => {
    if (budget <= 0) return undefined;
    if (loaded && opts.uploads && rec.size <= MAX_INLINE_TEXT_BYTES) {
      try { const bytes = opts.uploads.readUploadBytes(loaded); if (isTextSnippet(rec.mimeType, bytes)) return bytes.toString("utf8"); }
      catch { /* non-fatal */ }
      return undefined;
    }
    return !loaded ? fbSnip.files.get(rec.name) : undefined;
  };
  const emitBlock = (tag: string, attrs: string, raw: string, cap: number, dots = "...") => {
    const clipped = clipText(redact(raw), Math.max(0, cap), dots);
    budget = Math.max(0, budget - clipped.length);
    lines.push(`<${tag} ${attrs}>\n${clipped}\n</${tag}>`);
  };

  for (const id of ids) {
    const loaded = opts.uploads?.getUpload(id) ?? null;
    if (loaded?.record.internalOnly) continue;
    const fb = fbMap.get(id), rec: AttDesc | undefined = loaded?.record ?? fb;
    if (!rec) { lines.push(`- [附件] id=${id} (元数据暂不可用)`); continue; }

    const name = redact(rec.name).replace(/[\r\n]+/g, " ").trim() || "attachment";
    const dur = [rec.duration, rec.recordedDuration].find((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
    const dim = typeof rec.width === "number" && rec.width > 0 && typeof rec.height === "number" && rec.height > 0 ? `, ${rec.width}x${rec.height}` : "";
    const meta = `${rec.mimeType}, ${fmtBytes(rec.size)}${dur !== undefined ? `, ${Math.max(1, Math.round(dur))}s` : ""}${dim}`;
    const hint = `仅在有权限且需要执行时，可经 kulo_dispatch 传入 attachments:["${rec.id}"]`, line = (tag: string) => `- [${tag}] id=${rec.id} name=${name} (${meta})`;
    const emitFile = (tag: string, raw: string) => {
      lines.push(line(tag));
      emitBlock("file_content", `id="${escAttr(rec.id)}" name="${escAttr(name)}"`, raw, Math.min(MAX_INLINE_TEXT_CHARS, budget));
    };

    if (rec.kind === "audio") {
      const nativeAudio = matAudioIds.has(rec.id);
      const baseLabel = rec.presentation === "voice" ? "语音消息" : "音频";
      lines.push(line(nativeAudio ? `${baseLabel} · 已附带原生音频输入` : baseLabel));
      const tr = rec.transcript ?? fb?.transcript;
      const text = (tr?.status !== "failed" ? tr?.text?.trim() : "") || fbSnip.audios[audioIdx++] || "";
      if (!nativeAudio && text) {
        if (budget > 0) emitBlock("audio_transcript", `id="${escAttr(rec.id)}"`, text, budget, "…");
        else lines.push(`  (语音转写预算已满，id=${rec.id})`);
      } else if (!nativeAudio) lines.push(`  (${tr?.status === "failed" ? `转写失败${tr.error ? `：${redact(tr.error)}` : ""}` : "无语音转写"}；${hint})`);
    } else if (rec.kind === "image") {
      const svg = rec.mimeType.toLowerCase().startsWith("image/svg+xml") ? readInline(loaded, rec) : undefined;
      if (svg !== undefined) emitFile("SVG 图片 · 源码已内联", svg);
      else lines.push(line(
        mat === undefined ? `图片 · 历史附件，${hint}`
          : mat.has(rec.id) ? "图片 · 已附带视觉输入"
          : `图片 · 未内联视觉输入（${imgSkips?.get(rec.id) ?? "同步失败"}），${hint}`,
      ));
    } else if (rec.kind === "video") {
      const frames = videoFrameLabels.get(rec.id);
      const hasAud = videoHasAudio.has(rec.id);
      if (matVideoIds.has(rec.id)) {
        lines.push(line(`视频 · 已附带原生视频输入，${hint}`));
      } else if (frames?.length || hasAud) {
        const parts: string[] = [];
        if (frames?.length) parts.push(`已回退为 ${frames.length} 帧关键画面（时间点：${frames.join("、")}）`);
        if (hasAud) parts.push("并附带视频原声音频轨");
        lines.push(line(`视频 · ${parts.join("")}，${hint}`));
      } else lines.push(line(`视频 · 未内联，${hint}`));
      const tr = rec.transcript ?? fb?.transcript;
      if (!matVideoIds.has(rec.id) && tr?.status !== "failed" && tr?.text?.trim() && budget > 0) emitBlock("video_transcript", `id="${escAttr(rec.id)}"`, tr.text.trim(), Math.min(MAX_INLINE_TEXT_CHARS, budget));
    } else {
      const inlineText = readInline(loaded, rec);
      if (inlineText !== undefined) emitFile("文本文件 · 内容已内联", inlineText);
      else lines.push(line(`文件 · 未内联，${hint}`));
    }
  }
  return lines.length ? `<kulo_attachments>\n${lines.join("\n")}\n</kulo_attachments>` : "";
}

// --- Live Overlay, Client Selection & Delta Sync ---

export interface MainBrainLiveOverlay {
  busy: boolean; responseId?: string; streamingText: string; streamingThinking: string;
  activeTools: Array<{ id: string; name: string; status: string }>;
  queuedCount?: number; runFailure?: { reason?: MainBrainFailureReason; message: string; provider?: string; at: number };
}

export function mergeMainBrainLiveOverlay(base: LiveStreamState, overlay: MainBrainLiveOverlay | undefined): LiveStreamState {
  if (!overlay) return base;
  return compact({
    ...base, busy: base.busy || overlay.busy,
    streamingText: overlay.streamingText || base.streamingText,
    streamingThinking: overlay.streamingThinking || base.streamingThinking,
    activeTools: [
      ...base.activeTools,
      ...overlay.activeTools.map((t) => { const name = normalizeToolActionName(t.name); return { callId: t.id, name, actionMeta: buildLiveToolActionMeta(name) }; }),
    ],
    queuedCount: Math.max(base.queuedCount, overlay.queuedCount ?? 0),
    runFailure: overlay.runFailure
      ? compact({ reason: overlay.runFailure.reason ?? "main_brain", detail: overlay.runFailure.message, provider: overlay.runFailure.provider })
      : base.runFailure,
  }) as LiveStreamState;
}

export const isTerminalExternalRunState = (s: ExternalAgentRun["state"]) =>
  s === "completed" || s === "failed" || s === "cancelled" || s === "uncertain";

export function wasMainBrainRunSubmitted(s: ExternalAgentRun | undefined): boolean {
  if (!s || s.error === "Cancelled before native submission") return false;
  return s.state === "running" || s.state === "waiting" || s.state === "completed" || s.text.length > 0 || Boolean(s.streamingThinking) ||
    s.events.some((ev) => ev.type === "message" || ev.type === "thought" || ev.type === "tool" || ev.text === "Task accepted by local agent protocol");
}

export function selectMainBrainAntigravityClient(
  clients: Readonly<Record<string, ExternalClientConnection>> | undefined,
  envLookup: (envId: string) => EnvNodeDescriptor | undefined, localEnvId: string, boundId?: string,
): ExternalClientConnection | undefined {
  const online = Object.values(clients ?? {}).filter((c) => c.kind === "antigravity" && Boolean(envLookup(c.envId)?.online));
  return (boundId ? online.find((c) => c.id === boundId) : undefined) ?? online.find((c) => c.envId === localEnvId) ?? online[0];
}

export function buildMainBrainFallbackAlternatives(o: {
  externalClients?: Readonly<Record<string, ExternalClientConnection>>;
  defaultProvider?: string; defaultModel?: string; failedClientId?: string; kind?: ExternalAgentKind;
  envLookup: (envId: string) => EnvNodeDescriptor | undefined;
}): MainBrainFallbackAlternatives {
  const online = Object.values(o.externalClients ?? {}).filter((c) => Boolean(o.envLookup(c.envId)?.online));
  const label = (c: ExternalClientConnection) => `${externalClientDisplayName(c)} (${o.envLookup(c.envId)?.name ?? c.envId})`;
  const primaryKind = o.kind ?? "antigravity";
  const sameKind = online.filter((c) => c.kind === primaryKind && c.id !== o.failedClientId).map(label);
  return {
    otherOnlineAntigravityDevices: primaryKind === "antigravity" ? sameKind : [],
    ...(o.kind && o.kind !== "antigravity" ? { otherOnlineSameKindDevices: sameKind } : {}),
    otherExternalClients: online.filter((c) => c.kind !== primaryKind && c.id !== o.failedClientId).map(label),
    apiProviderLabel: o.defaultProvider && o.defaultModel ? `${o.defaultProvider}/${o.defaultModel}` : o.defaultModel || undefined,
  };
}

function formatReply(text: string, replyTo?: ChatReplyReference): string {
  if (!replyTo) return text;
  const head = `${replyTo.excerpt ? "【引用消息片段" : "【回复消息"}：${replyTo.role} #${replyTo.messageId}】`;
  const quote = replyTo.text.split("\n").map((l) => `> ${l}`).join("\n");
  return text ? `${head}\n${quote}\n\n${text}` : `${head}\n${quote}`;
}

export function extractMainBrainEntryPlainText(
  entry: EntryRecord, options?: { uploads?: MainBrainUploadReader; redact?: (t: string) => string; conversationId?: number },
): { role: string; isUser?: boolean; publicationRef?: string; text: string; retryPromptText?: string; attachmentIds?: string[]; createdAt?: number; source?: ChatMessageSource } | undefined {
  const redact = options?.redact ?? ((t: string) => t);
  const pub = extractPublicationPlainText(entry, { conversationId: options?.conversationId, redact });
  if (pub) return pub;
  const first = entry.model?.[0] as { timestamp?: unknown; content?: unknown } | undefined;
  const fallbackTs = typeof first?.timestamp === "number" && Number.isFinite(first.timestamp) && first.timestamp > 0 ? first.timestamp : undefined;

  if (VoiceTranscriptEntry.is(entry)) {
    if (entry.data.incomplete === true) return undefined;
    const raw = typeof entry.data.text === "string" ? entry.data.text.trim() : "";
    const text = raw ? redact(raw).trim() : "";
    if (!text) return undefined;
    const createdAt = typeof entry.data.createdAt === "number" && Number.isFinite(entry.data.createdAt) && entry.data.createdAt > 0
      ? entry.data.createdAt : fallbackTs;
    return compact({
      role: entry.data.role === "assistant" ? "Kulo（通话）" : "用户（通话）",
      isUser: entry.data.role === "user",
      text,
      createdAt,
    });
  }
  if (entry.kind === "kulo.voice.delegation") {
    const modelContent = first?.content as UserMessage["content"] | undefined;
    const parsed = modelContent !== undefined ? parseUserEntryContent(modelContent) : undefined;
    const rawStored = isRecord(entry.data) && typeof entry.data.rawUserText === "string" ? entry.data.rawUserText.trim() : "";
    const cleanText = redact(rawStored || (parsed ? stripVoiceDelegationScaffolding(parsed.text) : "")).trim();
    const dataAtts = isRecord(entry.data) && Array.isArray(entry.data.attachments)
      ? (entry.data.attachments as readonly unknown[]).filter((a): a is ChatAttachment => isRecord(a) && typeof a.id === "string")
      : [];
    const atts = dataAtts.length ? dataAtts : (parsed?.attachments ?? []);
    const attachmentIds = atts.map((a) => a.id);
    const attCtx = attachmentIds.length
      ? buildMainBrainAttachmentPromptContext({ uploads: options?.uploads, attachmentIds, fallbackAttachments: atts, modelContent, redact })
      : "";
    const text = [cleanText, attCtx].filter(Boolean).join("\n\n");
    return text ? compact({
      role: "用户（通话委派）", isUser: true, text, retryPromptText: cleanText || undefined,
      attachmentIds: attachmentIds.length ? attachmentIds : undefined,
      createdAt: chatReceiptData(entry.data).createdAt ?? fallbackTs,
      source: chatRoutingData(entry).source,
    }) : undefined;
  }
  if (KuloUserEntry.is(entry) || UserEntry.is(entry)) {
    const isKulo = KuloUserEntry.is(entry), modelContent = first?.content as UserMessage["content"] | undefined;
    if (!isKulo && modelContent === undefined) return undefined;
    const parsed = !isKulo ? parseUserEntryContent(modelContent!) : undefined;
    const retryPromptText = isKulo
      ? formatReply(typeof entry.data.text === "string" ? entry.data.text.trim() : "", entry.data.replyTo as ChatReplyReference | undefined)
      : parsed!.text.trim();
    const atts = isKulo
      ? (Array.isArray(entry.data.attachments) ? (entry.data.attachments as ChatAttachment[]).filter((a) => Boolean(a && typeof a.id === "string")) : [])
      : parsed!.attachments;
    const attachmentIds = atts.map((a) => a.id);
    const attCtx = attachmentIds.length
      ? buildMainBrainAttachmentPromptContext({ uploads: options?.uploads, attachmentIds, fallbackAttachments: atts, modelContent, redact }) : "";
    const text = [retryPromptText, attCtx].filter(Boolean).join("\n\n");
    return text ? compact({
      role: "用户", isUser: true, text, retryPromptText, attachmentIds: attachmentIds.length ? attachmentIds : undefined,
      createdAt: (isKulo ? chatReceiptData(entry.data).createdAt : undefined) ?? fallbackTs,
      source: isKulo ? chatRoutingData(entry).source : undefined,
    }) : undefined;
  }
  if (CoordinatorEventEntry.is(entry)) {
    const text = typeof first?.content === "string" ? first.content.trim() : "";
    return text ? { role: "系统事件", text } : undefined;
  }
  if (TurnAbortedEntry.is(entry)) {
    return { role: "系统事件", text: (typeof first?.content === "string" && first.content.trim()) || formatTurnAbortedModelContent(entry.data) };
  }
  if (AssistantEntry.is(entry)) {
    const blocks = (first as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content ?? [];
    const text = blocks.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text!.trim()).filter(Boolean).join("\n");
    return text ? { role: "Kulo", text } : undefined;
  }
  return undefined;
}

export const clientToExternalBinding = (c: ExternalClientConnection): ExternalAgentBinding => compact({
  kind: c.kind, envId: c.envId, executable: c.executable, acpArgs: c.acpArgs, agentRef: c.agentRef,
  cdpUrl: c.cdpUrl, experimental: c.experimental, version: c.version, verifiedAt: c.verifiedAt, capabilities: c.capabilities,
});

export interface MainBrainReplyUsage {
  modelId: string; provider: string; tokenUsage?: ExternalAgentTokenUsage;
  data: { usageClientId: string; usageClientLabel: string; usageAccountRef?: string };
}

/** Preserve the selected connection at the time of the reply, even if it is later renamed or removed. */
export function mainBrainReplyUsage(
  client: ExternalClientConnection, device: string | undefined, modelId: string,
  reported?: ExternalAgentTokenUsage, carried?: MainBrainReplyUsage,
): MainBrainReplyUsage {
  const provider = mainBrainProviderId(client.kind);
  const usageAccountRef = client.kind === "codex" && isExternalAccountRef(client.accountRef) ? client.accountRef : undefined;
  const usageClientLabel = [externalClientDisplayName(client), device?.trim()].filter(Boolean).join(" · ");
  // A deferred steer may finish on a different connection. Never debit its predecessor to this one.
  const same = carried && carried.modelId === modelId && carried.provider === provider &&
    carried.data.usageClientId === client.id && carried.data.usageAccountRef === usageAccountRef;
  return {
    modelId, provider, tokenUsage: addExternalAgentTokenUsage(same ? carried.tokenUsage : undefined, reported),
    data: compact({ usageClientId: client.id, usageClientLabel, usageAccountRef }),
  };
}

export const buildMainBrainAssistantMessage = (
  text: string, model: string, timestamp: number, provider = "acp:antigravity", reported?: ExternalAgentTokenUsage,
): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text }], api: "google-generative-ai", provider, model,
  usage: {
    ...(isExternalAgentTokenUsage(reported) ? reported : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop", timestamp,
});

export function buildMainBrainDeltaContext(opts: {
  orderedEntries: readonly EntryRecord[]; excludeEntryIds: ReadonlySet<number>; queuedInputEntryIds: ReadonlySet<number>;
  alreadyConsumedEntryIds?: ReadonlySet<number>; unscannedForegroundMinId?: number;
  prevSyncedThroughEntryId?: number; prevConsumedPubThroughEntryId?: number; unscannedPublicationMinId?: number;
  resetSession: boolean; envs: readonly EnvNodeDescriptor[]; uploads?: MainBrainUploadReader; redact: (t: string) => string;
  onReplay?: (entry: EntryRecord) => void; handover?: boolean; projectScope?: string | null;
  conversationId?: number; consumedPublicationRefs?: ReadonlySet<string>;
}): {
  deltaPrefix: string; fallbackInputEntryId?: number; highestReplayedEntryId?: number;
  firstSkippedUserId?: number; firstSkippedPublicationId?: number; replayedPublicationRefs: string[]; hasPrivateHealth: boolean;
} {
  const { orderedEntries, excludeEntryIds: excl, queuedInputEntryIds: queued, resetSession, envs, uploads, redact } = opts;
  const minQ = queued.size ? Math.min(...queued) : undefined, maxEx = excl.size ? Math.max(...excl) : undefined;
  let fallbackInputEntryId: number | undefined, hasPrivateHealth = false;
  let firstSkippedUserId: number | undefined = opts.unscannedForegroundMinId;
  let firstSkippedPublicationId: number | undefined = opts.unscannedPublicationMinId;
  const cands: Array<{
    entry: EntryRecord; id: number; line: string; priv: boolean;
    pubRef?: string; isUser: boolean; isPublication: boolean; isBackground: boolean;
  }> = [];
  const privateIds = privateEntryIds(orderedEntries);
  const markSkippedUser = (id: number) => { firstSkippedUserId = firstSkippedUserId === undefined ? id : Math.min(firstSkippedUserId, id); };
  const markSkippedPub = (id: number) => { firstSkippedPublicationId = firstSkippedPublicationId === undefined ? id : Math.min(firstSkippedPublicationId, id); };

  let speaker: string | undefined;
  for (const entry of orderedEntries) {
    if (KuloUserEntry.is(entry) || UserEntry.is(entry) || entry.kind === WORKSPACE_REPLY || entry.kind === "kulo.voice.delegation") {
      speaker = readWorkspaceAuthor(entry.data)?.name;
    }
    const id = Number(entry.id);
    const isVoiceDelegation = entry.kind === "kulo.voice.delegation";
    const isVoiceTranscript = VoiceTranscriptEntry.is(entry);
    const isPublication = ContentPublicationEntry.is(entry);
    const isWakeEvent = CoordinatorEventEntry.is(entry);
    const isUser = KuloUserEntry.is(entry) || UserEntry.is(entry) || isVoiceDelegation;
    if (queued.has(id) || (minQ !== undefined && id >= minQ)) {
      if (isUser) markSkippedUser(id);
      if (isPublication) markSkippedPub(id);
      continue;
    }
    if (excl.has(id) || opts.alreadyConsumedEntryIds?.has(id)) {
      if (marksPrivateHealthTurn(entry)) hasPrivateHealth = true;
      continue;
    }
    if (isUser && maxEx !== undefined && id > maxEx) {
      markSkippedUser(id);
      continue;
    }
    if (isVoiceTranscript) {
      if (entry.data.incomplete === true || privateIds.has(id) || marksPrivateHealthTurn(entry)) continue;
      if (opts.projectScope !== undefined) {
        const txScope = isRecord(entry.data) && (entry.data.projectScope === null || typeof entry.data.projectScope === "string")
          ? entry.data.projectScope : undefined;
        if (opts.projectScope ? txScope !== opts.projectScope : txScope !== undefined && txScope !== null) continue;
      }
    }
    if (isPublication) {
      if (privateIds.has(id) || marksPrivateHealthTurn(entry)) continue;
      if (opts.projectScope !== undefined && isRecord(entry.data) && entry.data.projectScope !== undefined) {
        if (entry.data.projectScope !== (opts.projectScope ?? null)) continue;
      }
    }
    const wakeRef = !resetSession && opts.conversationId !== undefined && isWakeEvent
      ? wakeConsumptionRef(opts.conversationId, id) : undefined;
    if (wakeRef && opts.consumedPublicationRefs?.has(wakeRef)) continue;
    const assistantProvider = AssistantEntry.is(entry) ? (entry.model?.[0] as { provider?: unknown } | undefined)?.provider : undefined;
    if (opts.handover) {
      if ((isUser ? !isRealUserEntry(entry) : (!AssistantEntry.is(entry) && !isVoiceTranscript && !isPublication))
        || privateIds.has(id) || marksPrivateHealthTurn(entry)) continue;
      if (KuloUserEntry.is(entry) && entry.data.text?.startsWith('{"type":"kulo.ui.action"')) continue;
      if (isRecord(entry.data) && Array.isArray(entry.data.relayRequestIds)) continue;
    } else if (!resetSession && isMainBrainProviderId(assistantProvider)) continue;
    const voice = opts.handover && KuloUserEntry.is(entry) && Array.isArray(entry.data.attachments)
      && entry.data.attachments.length && entry.data.attachments.every(a => isRecord(a) && a.kind === "audio");
    const ext = extractMainBrainEntryPlainText(entry, {
      uploads: opts.handover && !voice ? undefined : uploads, redact, conversationId: opts.conversationId,
    });
    if (!ext) continue;
    if (!resetSession && ext.publicationRef && opts.consumedPublicationRefs?.has(ext.publicationRef)) continue;
    if (opts.handover && ext.isUser && !voice && !isVoiceTranscript) {
      if (!ext.retryPromptText) continue;
      ext.text = ext.retryPromptText;
    }
    if (AssistantEntry.is(entry)) ext.role = readWorkspaceAuthor(entry.data)?.name ?? speaker ?? ext.role;
    const head = ext.isUser ? formatMainBrainMessageHeader({ receivedAt: ext.createdAt, source: ext.source, envs, redact, fallbackToNow: false }) : "";
    cands.push({
      entry, id, priv: marksPrivateHealthTurn(entry),
      pubRef: ext.publicationRef ?? wakeRef,
      isUser, isPublication, isBackground: isPublication || isWakeEvent,
      line: head ? `[${ext.role}] ${head} ${redact(ext.text)}` : `[${ext.role}] ${redact(ext.text)}`,
    });
  }

  const maxChars = resetSession ? RESET_DELTA_MAX_CHARS : DELTA_MAX_CHARS;
  const selectedById = new Map<number, (typeof cands)[number]>();
  let usedChars = 0;
  const tryTake = (item: (typeof cands)[number]) => {
    if (!selectedById.size && item.line.length > maxChars) {
      selectedById.set(item.id, { ...item, line: item.line.slice(-maxChars) });
      usedChars = maxChars;
      return false;
    }
    if (usedChars + item.line.length > maxChars) return false;
    selectedById.set(item.id, item);
    usedChars += item.line.length;
    return true;
  };
  if (resetSession) {
    // 1. Prioritize unread foreground inputs (`id > prevSync`), then 2. unconsumed publications (`#74..#78`), then 3. tail rebuild excerpt (MF-11).
    const prevSync = opts.prevSyncedThroughEntryId;
    const prevPub = opts.prevConsumedPubThroughEntryId;
    const isUnconsumedPub = (item: (typeof cands)[number]) =>
      item.isPublication
      && !(item.pubRef && opts.consumedPublicationRefs?.has(item.pubRef))
      && (prevPub === undefined || item.id > prevPub);
    if (prevSync !== undefined) {
      for (const item of cands) if (!item.isBackground && item.id > prevSync && !tryTake(item)) break;
    }
    if (prevPub !== undefined || opts.consumedPublicationRefs?.size) {
      for (const item of cands) if (isUnconsumedPub(item) && !selectedById.has(item.id) && !tryTake(item)) break;
    }
    let tailAdded = 0;
    for (let i = cands.length - 1; i >= 0 && tailAdded < RESET_DELTA_MAX_ENTRIES; i--) {
      const item = cands[i]!;
      if (!selectedById.has(item.id)) {
        if (!tryTake(item)) break;
        tailAdded++;
      }
    }
  } else {
    // Incremental sync (MF-11): contiguous foreground inputs first, then contiguous background publications/wakes.
    for (const item of cands) if (!item.isBackground && !tryTake(item)) break;
    for (const item of cands) if (item.isBackground && !tryTake(item)) break;
  }
  const kept = cands.filter((c) => selectedById.has(c.id)).map((c) => selectedById.get(c.id)!);

  const keptIds = new Set(kept.map((item) => item.id));
  const prevSyncCap = resetSession ? opts.prevSyncedThroughEntryId : undefined;
  const prevPubCap = resetSession ? opts.prevConsumedPubThroughEntryId : undefined;
  for (const cand of cands) {
    if (keptIds.has(cand.id)) continue;
    if (cand.isUser && (prevSyncCap === undefined || cand.id > prevSyncCap)) markSkippedUser(cand.id);
    if (cand.isPublication
        && !(cand.pubRef && opts.consumedPublicationRefs?.has(cand.pubRef))
        && (prevPubCap === undefined || cand.id > prevPubCap)) {
      markSkippedPub(cand.id);
    }
  }
  let highestReplayedEntryId: number | undefined;
  const replayedPublicationRefs: string[] = [];
  for (const item of kept) {
    opts.onReplay?.(item.entry);
    if (item.priv) hasPrivateHealth = true;
    if (item.isUser && (firstSkippedUserId === undefined || item.id < firstSkippedUserId)) {
      fallbackInputEntryId = item.id;
    }
    if (item.pubRef) replayedPublicationRefs.push(item.pubRef);
    // Background publications and background wakes never advance the foreground input cursor.
    if (!item.isBackground) {
      if (firstSkippedUserId === undefined || item.id < firstSkippedUserId) {
        highestReplayedEntryId = Math.max(highestReplayedEntryId ?? 0, item.id);
      }
    }
  }
  const truncated = kept.length < cands.length;
  const header = opts.handover
    ? "以下为较早的对话摘录。助手旧答不代表用户确认。当前称呼、偏好和约定以本轮要求及已提供的最新 USER.md、MEMORY.md 为准，只从旧对话补充未冲突的事实。"
      + (resetSession && truncated ? "较早内容已截断。" : "")
    : resetSession && truncated
      ? "以下为本次会话未同步的历史或后台事件（历史已截断，仅在已授权检索时按需查找原话），请自然衔接上下文（勿复述此标记）："
      : "以下为本次会话未同步的历史或后台事件，请自然衔接上下文（勿复述此标记）：";
  const deltaPrefix = kept.length
    ? `<kulo_conversation_sync>\n${header}\n${kept.map((i) => i.line).join("\n")}\n</kulo_conversation_sync>`
    : "";
  return {
    deltaPrefix, fallbackInputEntryId, highestReplayedEntryId,
    firstSkippedUserId, firstSkippedPublicationId, replayedPublicationRefs, hasPrivateHealth,
  };
}

export const MAIN_BRAIN_COMPACTION_FALLBACK_TURNS = 40;
export const shortPromptHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function planMainBrainTurnInstructions(opts: {
  promptCtx: MainBrainPromptContext; reanchor: boolean; prev?: MainBrainInstructionDeliveryState;
  preferences?: string; preferencesHash?: string; livingSummary?: string; separateStaticChannel?: boolean; extraInlineChars?: number;
}): {
  staticPrompt: string; staticHash: string; bindingHash: string; identityHash: string;
  targetIdentityHash: string; identityDelivered: boolean; sessionSeed?: string; contextDelta?: string;
} {
  const { promptCtx, reanchor, prev, preferences, preferencesHash, livingSummary } = opts;
  const combinedCap = isEnLang(promptCtx.language) ? 3_800 : 2_200;
  const fullIdentityDelta = buildMainBrainIdentityDelta(
    { language: promptCtx.language, userName: promptCtx.userName, identityDocuments: promptCtx.identityDocuments, redact: promptCtx.redact },
    { emitClearedWhenEmpty: true },
  );
  const targetIdentityHash = shortPromptHash(fullIdentityDelta);
  const identityChanged = Boolean(prev?.identityHash !== undefined && prev.identityHash !== targetIdentityHash);
  const curSnap = captureMainBrainIdentitySnapshot(promptCtx);
  recordPlannedIdentitySnapshot(targetIdentityHash, curSnap);
  const convKey = promptCtx.conversationId !== undefined ? String(promptCtx.conversationId) : undefined;
  const { priorSnap, baselineDiff, activeCursor } = identityChanged
    ? resolveIdentityBaselineState({ prevIdentityHash: prev!.identityHash, targetIdentityHash, conversationKey: convKey, prevState: prev, curSnap })
    : { priorSnap: undefined, baselineDiff: undefined, activeCursor: undefined };
  const renderedBlocks: RenderedIdentityDocBlock[] = [], nextCursorRanges: Record<string, [number, number]> = {};
  const reanchorTrack = reanchor && identityChanged
    ? { baselineDiff, syncCursor: activeCursor, renderedBlocksOut: renderedBlocks, nextCursorOut: nextCursorRanges }
    : undefined;
  const staticPrompt = buildMainBrainStaticPrompt(promptCtx, {
    ...(opts.extraInlineChars ? { extraInlineChars: opts.extraInlineChars } : {}),
    ...(reanchor && identityChanged && priorSnap ? { priorIdentitySnapshot: priorSnap } : {}),
    ...reanchorTrack,
  });
  const staticHash = shortPromptHash(staticPrompt);
  if (identityChanged && baselineDiff && !baselineDiff.hasKnownBaseline && prev?.staticHash === staticHash) {
    const idBody = curSnap.docs.get("identity-agreement.md");
    if (idBody !== undefined) baselineDiff.docs.set("identity-agreement.md", { status: "unchanged", changeStart: idBody.length, changeEnd: idBody.length });
  }
  const bindingHash = shortPromptHash(JSON.stringify({ p: promptCtx.topicProjectId ?? "", d: promptCtx.topicTargetDeviceId ?? "" }));
  const effectiveSeparateStatic = Boolean(opts.separateStaticChannel) && usesOutOfBandStaticSoulChannel(promptCtx.kind, promptCtx.posture);
  const sessionSeed = reanchor
    ? (buildMainBrainSessionSeed({ ...promptCtx, livingSummary }, {
        staticPromptLength: effectiveSeparateStatic ? 0 : staticPrompt.length,
        extraInlineChars: opts.extraInlineChars, includeWrapperOverhead: true,
        ...(identityChanged && priorSnap ? { priorIdentitySnapshot: priorSnap } : {}),
        ...reanchorTrack,
      }) || undefined)
    : undefined;
  const skillCost = (opts.extraInlineChars ?? 0) > 0 ? 2 + opts.extraInlineChars! : 0;
  const maxDeltaChars = Math.max(0, combinedCap - (effectiveSeparateStatic ? 0 : staticPrompt.length + 2) - skillCost - INLINE_CONTEXT_DELTA_WRAPPER_CHARS);
  const deltaParts: string[] = [];
  if (!reanchor && preferences && prev?.preferencesHash !== preferencesHash) deltaParts.push(preferences);
  if (!reanchor && prev?.bindingHash !== undefined && prev.bindingHash !== bindingHash) deltaParts.push(buildMainBrainBindingDelta(promptCtx));
  let surgicalComplete = true;
  if (!reanchor && identityChanged) {
    const identityCap = Math.max(0, maxDeltaChars - (deltaParts.length ? deltaParts.join("\n\n").length + 2 : 0));
    const surgical = buildMainBrainSurgicalIdentityDelta(
      { language: promptCtx.language, userName: promptCtx.userName, identityDocuments: promptCtx.identityDocuments, redact: promptCtx.redact },
      priorSnap, identityCap, { baselineDiff, syncCursor: activeCursor, renderedBlocksOut: renderedBlocks, nextCursorOut: nextCursorRanges },
    );
    surgicalComplete = surgical.complete && Boolean(surgical.text);
    if (surgical.text) deltaParts.push(surgical.text);
  }
  let rawDelta = deltaParts.filter(Boolean).join("\n\n");
  if (rawDelta && rawDelta.length > maxDeltaChars) {
    rawDelta = maxDeltaChars <= 1 ? (maxDeltaChars === 1 ? "…" : "") : `${rawDelta.slice(0, maxDeltaChars - 1).trimEnd()}…`;
    if (!reanchor && identityChanged) surgicalComplete = false;
  }
  const identityDelivered = !identityChanged || verifyMainBrainTurnIdentityDelivery({
    reanchor, kind: promptCtx.kind, posture: promptCtx.posture, combinedCap, skillCost, outOfBand: effectiveSeparateStatic,
    staticPrompt, sessionSeed, contextDelta: rawDelta || undefined, maxDeltaChars, surgicalComplete,
    priorSnap, baselineDiff, activeCursor, curSnap, renderedBlocks,
  });
  const nextCur = identityChanged && !identityDelivered && Object.keys(nextCursorRanges).length > 0
    ? { baseHash: prev!.identityHash!, targetHash: targetIdentityHash, ranges: nextCursorRanges } : undefined;
  recordPendingProgressiveSyncCursor(prev, nextCur);
  const identityHash = identityChanged && !identityDelivered ? prev!.identityHash! : targetIdentityHash;
  return { staticPrompt, staticHash, bindingHash, identityHash, targetIdentityHash, identityDelivered, sessionSeed, contextDelta: rawDelta || undefined };
}

export function shouldReanchorMainBrainInstructions(prev: MainBrainInstructionDeliveryState | undefined, sameClient: boolean, hasSession: boolean): boolean {
  if (!sameClient || !hasSession || !prev || prev.needsCompactionReanchor) return true;
  return prev.peakUsedTokens === undefined && prev.turnsSinceBootstrap >= MAIN_BRAIN_COMPACTION_FALLBACK_TURNS;
}

export function advanceMainBrainInstructionState(opts: {
  prev?: MainBrainInstructionDeliveryState; sameClient: boolean; reanchored: boolean; conversationId?: number | string;
  staticHash: string; bindingHash: string; identityHash: string; preferencesHash?: string; compacted?: boolean; usedTokens?: number;
}): MainBrainInstructionDeliveryState {
  const prev = opts.sameClient ? opts.prev : undefined, used = opts.usedTokens, prevPeak = prev?.peakUsedTokens ?? 0;
  const tokenDropped = !opts.reanchored && used !== undefined && prevPeak >= 24_000 && used <= prevPeak * 0.65 && (prevPeak - used) >= 12_000;
  const compactedNow = Boolean(opts.compacted || tokenDropped), turnsSinceBootstrap = opts.reanchored ? 1 : (prev?.turnsSinceBootstrap ?? 0) + 1;
  const peakUsedTokens = compactedNow || opts.reanchored ? used : used !== undefined ? Math.max(prevPeak, used) : prev?.peakUsedTokens;
  const lastUsedTokens = used ?? (opts.reanchored ? undefined : prev?.lastUsedTokens);
  const needsCompactionReanchor = compactedNow ? true : opts.reanchored ? false : Boolean(prev?.needsCompactionReanchor);
  return attachCommittedIdentityStateMeta({
    staticHash: opts.staticHash, bindingHash: opts.bindingHash, identityHash: opts.identityHash, turnsSinceBootstrap, needsCompactionReanchor,
    ...(opts.preferencesHash ? { preferencesHash: opts.preferencesHash } : {}),
    ...(peakUsedTokens !== undefined ? { peakUsedTokens } : {}), ...(lastUsedTokens !== undefined ? { lastUsedTokens } : {}),
  }, { prev: opts.prev, sameClient: opts.sameClient, identityHash: opts.identityHash, conversationKey: opts.conversationId !== undefined ? String(opts.conversationId) : undefined });
}
