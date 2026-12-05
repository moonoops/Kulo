import {
  externalClientDisplayName,
  localizeDefaultRolePreset,
  redactSensitiveText,
  type EnvNodeDescriptor,
  type ExternalClientConnection,
  type IdentityFile,
  type KuloLanguage,
  type ProjectView,
  type RolePreset,
} from "@kulo/protocol";

export interface MainBrainPromptContext {
  agentName?: string;
  nowMs?: number;
  language?: string;
  identityDocuments?: ReadonlyArray<{ file: IdentityFile | string; text: string }>;
  envs?: readonly EnvNodeDescriptor[];
  localEnvId?: string;
  projects?: readonly ProjectView[];
  roles?: Readonly<Record<string, RolePreset>>;
  externalClients?: Readonly<Record<string, ExternalClientConnection>>;
  topicProjectId?: string;
  topicTargetDeviceId?: string;
  sourceDeviceId?: string;
  redact?: (text: string) => string;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MAX_IDENTITY_DOC_CHARS = 8_000;
const MAX_TOTAL_APPEND_CHARS = 32_000;

export interface MainBrainMessageMeta {
  receivedAt?: number;
  source?: { deviceId?: string; name?: string; kind?: string };
  sourceDeviceId?: string;
  envs?: readonly EnvNodeDescriptor[];
  redact?: (text: string) => string;
  fallbackToNow?: boolean;
  attachmentContext?: string;
}

export function formatMainBrainLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const tz = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} (${WEEKDAYS[d.getDay()]!}, UTC${tz})`;
}

export function formatMainBrainMessageHeader(meta: MainBrainMessageMeta): string {
  const hasTs = typeof meta.receivedAt === "number" && Number.isFinite(meta.receivedAt) && meta.receivedAt > 0;
  const ts = hasTs
    ? formatMainBrainLocalTimestamp(meta.receivedAt!)
    : meta.fallbackToNow !== false
      ? formatMainBrainLocalTimestamp(Date.now())
      : "";
  const deviceId = meta.source?.deviceId?.trim() || meta.sourceDeviceId?.trim() || "";
  const rawName =
    meta.source?.name?.trim() ||
    (deviceId ? meta.envs?.find((env) => env.id === deviceId)?.name?.trim() : undefined) ||
    "";
  const deviceName = rawName ? (meta.redact ? meta.redact(rawName) : rawName) : "";
  let devicePart = "";
  if (deviceName && deviceId) {
    devicePart = `发消息设备: ${deviceName} (${deviceId})`;
  } else if (deviceName) {
    devicePart = `发消息设备: ${deviceName}`;
  } else if (deviceId) {
    devicePart = `发消息设备: ${deviceId}`;
  }
  const parts = [ts, devicePart].filter(Boolean);
  return parts.length > 0 ? `[${parts.join(" | ")}]` : "";
}

export function formatMainBrainUserPrompt(text: string, meta: MainBrainMessageMeta): string {
  const body = [text.trim(), meta.attachmentContext?.trim() ?? ""].filter(Boolean).join("\n\n") || "(请查看附件)";
  const header = formatMainBrainMessageHeader({ ...meta, fallbackToNow: true });
  return header ? `${header}\n${body}` : body;
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n…(truncated)`;
}

function compactPromptField(text: string | undefined, maxChars: number): string {
  const collapsed = (text ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  return chars.length <= maxChars ? collapsed : `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

/**
 * Builds the concise dynamic system prompt appended via ACP `_meta.antigravity.systemPrompt.append`
 * on both `session/new` and `session/resume`.
 */
export function buildMainBrainSystemPromptAppend(ctx: MainBrainPromptContext): string {
  const agentName = ctx.agentName?.trim() || "Kulo";
  const rawLang = ctx.language?.trim();
  const isEn = rawLang?.toLowerCase().startsWith("en") ?? false;
  const roleLang: KuloLanguage = isEn ? "en" : "zh-CN";
  const redact = (value: string) => redactSensitiveText(ctx.redact?.(value) ?? value);
  const sections: string[] = [];

  if (isEn) {
    sections.push(
      [
        `# Dynamic Runtime Context (${agentName} Main Brain)`,
        `- Reply style: speak naturally, concisely, and warmly in first person. Default to English and follow the user's language when they write in another language; avoid lecturing, coding-assistant jargon, or exposing internal tool names or protocol details.`,
        `- Available capabilities: native web search (search_web), plus Kulo MCP tools: kulo_memory (long-term memory & history search), kulo_dispatch (cross-device task dispatch to execution agents), and kulo_tasks (inspect or stop background tasks).`,
        `- Attachments & session lifecycle: voice transcripts (<audio_transcript>), text files (<file_content>), and attachment manifests (<kulo_attachments>) accompany messages, with images attached directly as visual input when supported; pass un-inlined large/binary files via kulo_dispatch(attachments) by attachment id. Host restarts and resumes sessions on demand — a low-level server restart notice during resume is normal lifecycle behavior, not a crash; [KULO_TURN_ABORTED] means the user manually stopped the previous turn.`,
        `- Hard security & privacy redlines:`,
        `  1) Never output, solicit, or store plaintext API keys, tokens, passwords, or credentials in memory;`,
        `  2) Never write private Apple Health details into long-term memory or public summaries;`,
        `  3) Briefly confirm with the user before deleting data, sending outbound messages, or making irreversible changes.`,
      ].join("\n"),
    );

    sections.push(
      [
        "# Multi-Device Dispatch Ownership (3+1)",
        "1. Topic bound to a project: default directly to that project's device and workspace;",
        "2. General background work with no device specified (research, scripts, data processing): default to the always-on host (prefer the online node marked local/always-on);",
        "3. Tasks explicitly targeting 'my computer / my desktop / my screen': dispatch to the sender device;",
        "4. When target device is ambiguous, project names collide, or the device is offline: politely confirm in one sentence — never guess.",
      ].join("\n"),
    );
  } else {
    const defaultLangRule =
      rawLang && !rawLang.toLowerCase().startsWith("zh")
        ? `默认使用 ${rawLang} 回复，并跟随用户实际使用的语言`
        : "默认使用中文回复，并跟随用户中/英文实际使用的语言";
    sections.push(
      [
        `# 动态运行上下文（${agentName} 主脑）`,
        `- 回复风格：以第一人称自然、简洁、有人情味地交流（${defaultLangRule}），不说教、不带代码助手腔调、不暴露内部工具名或底层协议细节。`,
        `- 当前可用能力：原生联网搜索（search_web），以及 Kulo MCP 工具：kulo_memory（记忆读写与历史检索）、kulo_dispatch（跨设备派单给执行智能体）、kulo_tasks（查任务状态或停止任务）。`,
        `- 附件与会话生命周期：语音消息文字稿（<audio_transcript>）、文本文件内容（<file_content>）及附件清单（<kulo_attachments>）会随消息提供，图片尽量直接作为视觉输入附带；未内联的大文件或二进制附件可凭附件 id 经 kulo_dispatch(attachments) 交给执行智能体处理。宿主按需拉起并恢复会话，恢复时若出现底层 server restart 提示属正常生命周期，不代表进程崩溃；若见 [KULO_TURN_ABORTED] 则表示上一轮被用户主动停止。`,
        `- 硬安全与隐私红线：`,
        `  1) 绝不输出、索取或往记忆中写入任何 API Key、Token、密码等凭据明文；`,
        `  2) 绝不将 Apple Health 等私密健康明细写入长期记忆或公共摘要；`,
        `  3) 涉及删除数据、外发消息或不可逆变更前，先向用户简短确认。`,
      ].join("\n"),
    );

    sections.push(
      [
        "# 多设备派单归属原则（3+1）",
        "1. 已绑定项目的话题：默认直达该项目所在设备与目录；",
        "2. 未指明设备的通用后台任务（调研、脚本、数据处理等）：默认派往常驻主机（优先标有「本机/常驻」的在线节点）；",
        "3. 明确涉及「我这台 / 我桌面 / 我屏幕」的任务：派往当前发消息设备；",
        "4. 目标设备模糊、同名项目歧义或设备离线时：用一句话礼貌确认，绝不瞎猜。",
      ].join("\n"),
    );
  }

  const scopeLines: string[] = [];
  if (ctx.topicProjectId) {
    scopeLines.push(isEn ? `- Bound project: ${ctx.topicProjectId}` : `- 当前话题绑定项目：${ctx.topicProjectId}`);
  }
  if (ctx.topicTargetDeviceId) {
    scopeLines.push(isEn ? `- Target execution device: ${ctx.topicTargetDeviceId}` : `- 当前话题指定执行设备：${ctx.topicTargetDeviceId}`);
  }

  const envLines = (ctx.envs ?? []).slice(0, 16).map((env) => {
    const status = env.online ? (isEn ? "online" : "在线") : (isEn ? "offline" : "离线");
    const localTag = ctx.localEnvId && env.id === ctx.localEnvId ? (isEn ? ", local/always-on" : "，本机/常驻") : "";
    return `  - ${redact(env.name)} (id=${env.id}, ${env.platform}, ${status}${localTag})`;
  });
  if (envLines.length > 0) {
    scopeLines.push((isEn ? "- Devices:\n" : "- 设备列表：\n") + envLines.join("\n"));
  }

  const projectLines = (ctx.projects ?? [])
    .filter((p) => !p.deletedAt)
    .slice(0, 20)
    .map((p) => {
      const workspace = compactPromptField(redact(p.workspaceDir), 120);
      return workspace
        ? `  - ${redact(p.name)} (id=${p.id}, device=${p.deviceId}, workspace=${workspace})`
        : `  - ${redact(p.name)} (id=${p.id}, device=${p.deviceId})`;
    });
  if (projectLines.length > 0) {
    scopeLines.push((isEn ? "- Authorized projects:\n" : "- 已授权项目：\n") + projectLines.join("\n"));
  }

  const roleLines = Object.values(ctx.roles ?? {})
    .filter((role) => role.enabled !== false)
    .slice(0, 20)
    .map((rawRole) => {
      const role = localizeDefaultRolePreset(rawRole, roleLang);
      const target = role.external ? `${role.external.kind}@${role.external.envId}` : "builtin";
      const ro = role.readOnly ? (isEn ? ", read-only" : "，只读") : "";
      const when = compactPromptField(redact(role.whenToUse), 80);
      const whenPart = when ? (isEn ? ` — when: ${when}` : ` — 适用：${when}`) : "";
      return `  - ${redact(role.label)} (id=${role.id}, ${target}${ro})${whenPart}`;
    });
  if (roleLines.length > 0) {
    scopeLines.push((isEn ? "- Dispatchable agents:\n" : "- 可派单智能体：\n") + roleLines.join("\n"));
  }

  const clientLines = Object.values(ctx.externalClients ?? {})
    .slice(0, 16)
    .map((client) => `  - ${redact(externalClientDisplayName(client))} (id=${client.id}, kind=${client.kind}, env=${client.envId})`);
  if (clientLines.length > 0) {
    scopeLines.push((isEn ? "- Connected external clients:\n" : "- 已连接第三方客户端：\n") + clientLines.join("\n"));
  }

  if (scopeLines.length > 0) {
    sections.push(`${isEn ? "# Current Environment Snapshot" : "# 当前环境快照"}\n${scopeLines.join("\n")}`);
  }

  const docs = (ctx.identityDocuments ?? []).filter((doc) => doc.text.trim().length > 0);
  if (docs.length > 0) {
    const docBlocks = docs.map((doc) => `## ${doc.file}\n${truncateText(redact(doc.text), MAX_IDENTITY_DOC_CHARS)}`);
    sections.push(`${isEn ? "# Identity & Relationship Agreements" : "# 身份与关系约定"}\n${docBlocks.join("\n\n")}`);
  }

  const joined = sections.join("\n\n");
  return joined.length <= MAX_TOTAL_APPEND_CHARS ? joined : `${joined.slice(0, MAX_TOTAL_APPEND_CHARS)}\n…`;
}
