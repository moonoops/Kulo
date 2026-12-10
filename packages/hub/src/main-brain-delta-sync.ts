import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import {
  EXTERNAL_CLIENT_KIND_LABELS, externalClientDisplayName, isMainBrainProviderId, isVisionImageMime, redactSensitiveText,
  type ChatAttachment, type ChatReplyReference, type EnvNodeDescriptor,
  type ExternalAgentBinding, type ExternalAgentKind, type ExternalAgentRun, type ExternalClientConnection, type LiveStreamState,
} from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { marksPrivateHealthTurn } from "./builtin-memory-entries.js";
import { chatReceiptData, chatRoutingData, type ChatMessageSource } from "./chat-submissions.js";
import { compact, isRecord } from "./core/validation.js";
import { formatMainBrainMessageHeader } from "./prompts/main-brain-acp.js";
import { CoordinatorEventEntry } from "./state.js";
import { buildLiveToolActionMeta, normalizeToolActionName } from "./tool-surface.js";
import { TurnAbortedEntry, formatTurnAbortedModelContent } from "./turn-aborted.js";
import { KuloUserEntry } from "./ui-cards.js";
import {
  MAX_INLINE_TEXT_BYTES, MAX_INLINE_TEXT_CHARS, parseUserEntryContent,
  type KuloUploadStore, type StoredUploadRecord,
} from "./uploads.js";

// --- Local-Managed Ambient Fallback (never calls paid cloud APIs) ---

export type MainBrainErrorCategory = "quota_exhausted" | "offline" | "auth_expired" | "isolation_failed" | "runtime_error";
export type MainBrainFailureReason = "main_brain_quota" | "main_brain_offline" | "main_brain_auth" | "main_brain_isolation" | "main_brain";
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

const REASON_MAP: Record<MainBrainErrorCategory, MainBrainFailureReason> = {
  quota_exhausted: "main_brain_quota", offline: "main_brain_offline", auth_expired: "main_brain_auth",
  isolation_failed: "main_brain_isolation", runtime_error: "main_brain",
};
const ERROR_RULES: ReadonlyArray<readonly [MainBrainErrorCategory, readonly string[]]> = [
  ["isolation_failed", ["main_brain_isolation_failed", "isolation"]],
  ["auth_expired", ["-32000", "unauthenticated", "not logged in", "not authenticated", "auth_required", "login", "oauth", "401"]],
  ["quota_exhausted", ["quota", "rate limit", "rate_limit", "resource_exhausted", "429", "exhausted", "限流", "配额"]],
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
    : `${zhBrand} 登录态已过期，请检查登录状态后重试。`;
  const authEn = clientKind === "antigravity"
    ? `${enBrand} sign-in expired. Run agy acp --login and retry.`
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
    case "isolation_failed":
      return [
        `${zhBrand} 未通过隔离校验`, `${enBrand} isolation check failed`,
        `${zhBrand} 主脑未通过隔离校验，已中止启动。`, `${enBrand} startup blocked by safety isolation checks.`,
        `请检查配置，${ZH_SW}`, ` Check config, ${EN_SW}`, true,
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
const MAX_ATT_CHARS = 36_000, DELTA_MAX_CHARS = 24_000, ATT_PREFIX = "<!--kulo-attachment-context-->";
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
  modelContent?: UserMessage["content"]; materializedImageIds?: ReadonlySet<string>; redact?: (t: string) => string;
}): string {
  const redact = opts.redact ?? ((t: string) => t), mat = opts.materializedImageIds;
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
    const hint = `可经 kulo_dispatch 传入 attachments:["${rec.id}"]`, line = (tag: string) => `- [${tag}] id=${rec.id} name=${name} (${meta})`;
    const emitFile = (tag: string, raw: string) => {
      lines.push(line(tag));
      emitBlock("file_content", `id="${escAttr(rec.id)}" name="${escAttr(name)}"`, raw, Math.min(MAX_INLINE_TEXT_CHARS, budget));
    };

    if (rec.kind === "audio") {
      lines.push(line(rec.presentation === "voice" ? "语音消息" : "音频"));
      const tr = rec.transcript ?? fb?.transcript;
      const text = (tr?.status !== "failed" ? tr?.text?.trim() : "") || fbSnip.audios[audioIdx++] || "";
      if (text) {
        if (budget > 0) emitBlock("audio_transcript", `id="${escAttr(rec.id)}"`, text, budget, "…");
        else lines.push(`  (语音转写预算已满，id=${rec.id})`);
      } else lines.push(`  (${tr?.status === "failed" ? `转写失败${tr.error ? `：${redact(tr.error)}` : ""}` : "无语音转写"}；${hint})`);
    } else if (rec.kind === "image") {
      const svg = rec.mimeType.toLowerCase().startsWith("image/svg+xml") ? readInline(loaded, rec) : undefined;
      if (svg !== undefined) emitFile("SVG 图片 · 源码已内联", svg);
      else lines.push(line(
        mat === undefined ? `图片 · 历史附件，${hint}`
          : mat.has(rec.id) ? "图片 · 已附带视觉输入"
          : `图片 · 未内联视觉输入（${imgSkips?.get(rec.id) ?? "同步失败"}），${hint}`,
      ));
    } else if (rec.kind === "video") {
      lines.push(line(`视频 · 未内联，${hint}`));
      const tr = rec.transcript ?? fb?.transcript;
      if (tr?.status !== "failed" && tr?.text?.trim() && budget > 0) emitBlock("video_transcript", `id="${escAttr(rec.id)}"`, tr.text.trim(), Math.min(MAX_INLINE_TEXT_CHARS, budget));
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
  queuedCount?: number; runFailure?: { reason?: MainBrainFailureReason; message: string; at: number };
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
    runFailure: overlay.runFailure ? { reason: overlay.runFailure.reason ?? "main_brain", detail: overlay.runFailure.message } : base.runFailure,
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
  entry: EntryRecord, options?: { uploads?: MainBrainUploadReader; redact?: (t: string) => string },
): { role: string; isUser?: boolean; text: string; retryPromptText?: string; attachmentIds?: string[]; createdAt?: number; source?: ChatMessageSource } | undefined {
  const redact = options?.redact ?? ((t: string) => t);
  const first = entry.model?.[0] as { timestamp?: unknown; content?: unknown } | undefined;
  const fallbackTs = typeof first?.timestamp === "number" && Number.isFinite(first.timestamp) && first.timestamp > 0 ? first.timestamp : undefined;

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

export const buildMainBrainAssistantMessage = (
  text: string, model: string, timestamp: number, provider = "acp:antigravity",
): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text }], api: "google-generative-ai", provider, model,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop", timestamp,
});

export function buildMainBrainDeltaContext(opts: {
  orderedEntries: readonly EntryRecord[]; excludeEntryIds: ReadonlySet<number>; queuedInputEntryIds: ReadonlySet<number>;
  resetSession: boolean; envs: readonly EnvNodeDescriptor[]; uploads?: MainBrainUploadReader; redact: (t: string) => string;
}): { deltaPrefix: string; fallbackInputEntryId?: number; highestReplayedEntryId?: number; hasPrivateHealth: boolean } {
  const { orderedEntries, excludeEntryIds: excl, queuedInputEntryIds: queued, resetSession, envs, uploads, redact } = opts;
  const minQ = queued.size ? Math.min(...queued) : undefined, maxEx = excl.size ? Math.max(...excl) : undefined;
  let fallbackInputEntryId: number | undefined, hasPrivateHealth = false;
  const cands: Array<{ id: number; line: string; priv: boolean }> = [];

  for (const entry of orderedEntries) {
    const id = Number(entry.id);
    if (queued.has(id) || (minQ !== undefined && id >= minQ)) continue;
    const isUser = KuloUserEntry.is(entry) || UserEntry.is(entry);
    if (excl.has(id)) { if (marksPrivateHealthTurn(entry)) hasPrivateHealth = true; continue; }
    if (isUser && maxEx !== undefined && id > maxEx) continue;
    if (isUser) fallbackInputEntryId = id;
    const assistantProvider = AssistantEntry.is(entry) ? (entry.model?.[0] as { provider?: unknown } | undefined)?.provider : undefined;
    if (!resetSession && isMainBrainProviderId(assistantProvider)) continue;
    const ext = extractMainBrainEntryPlainText(entry, { uploads, redact });
    if (!ext) continue;
    const head = ext.isUser ? formatMainBrainMessageHeader({ receivedAt: ext.createdAt, source: ext.source, envs, redact, fallbackToNow: false }) : "";
    cands.push({ id, priv: marksPrivateHealthTurn(entry), line: head ? `[${ext.role}] ${head} ${redact(ext.text)}` : `[${ext.role}] ${redact(ext.text)}` });
  }

  const keptRev: typeof cands = [];
  for (let i = cands.length - 1, chars = 0; i >= 0; i--) {
    const item = cands[i]!;
    if (!keptRev.length && item.line.length > DELTA_MAX_CHARS) { keptRev.push({ ...item, line: item.line.slice(-DELTA_MAX_CHARS) }); break; }
    if (chars + item.line.length > DELTA_MAX_CHARS) break;
    keptRev.push(item); chars += item.line.length;
  }

  const kept = keptRev.reverse();
  let highestReplayedEntryId: number | undefined;
  for (const item of kept) { if (item.priv) hasPrivateHealth = true; highestReplayedEntryId = Math.max(highestReplayedEntryId ?? 0, item.id); }
  const deltaPrefix = kept.length
    ? `<kulo_conversation_sync>\n以下为本次会话未同步的历史或后台事件，请自然衔接上下文（勿复述此标记）：\n${kept.map((i) => i.line).join("\n")}\n</kulo_conversation_sync>`
    : "";
  return { deltaPrefix, fallbackInputEntryId, highestReplayedEntryId, hasPrivateHealth };
}
