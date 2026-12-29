import { isPreviewRun, memberReplyMode } from "./orchestrator-preview.js";
import os from "node:os";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, GenerationTask, hook, LiveDoc, ToolTask, type Harness, type HookApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { canonicalExecutionPath, isApplicationPrivatePath, KULO_CORE_STATE_SENSITIVE_NAMES, type EnvManager } from "@kulo/env";
import { classifyShellSafetyFloor, commandEnvironmentDeviceId, type ExecutionTrustMode, type ProjectRecord, type TicketRecord } from "@kulo/protocol";
import { createProactiveWakeBeforeToolHook } from "./assistant-proactive-guard.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { toolErrorResult } from "./core/tool-helpers.js";
import { preferenceInstruction, tidyPreference } from "./memory-preference-language.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-assistant.js";
import * as S from "./state.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { isScopedWorkspace, workspaceProjectAllowed, workspaceToolAllowed, workspaceTopic } from "./workspace-context.js";
import { workspaceDirectories } from "./workspace-rules.js";
import { workspaceSpeakerEnabled } from "./workspace-system-agents.js";

// A name can contain 查, an identifier can contain dots and two preferences
// can be joined by "and". Look for another instruction, not those characters.
function hasAdditionalRequest(fact: string) {
  // This guard handles a single clause. Leave multi-sentence requests and
  // links to normal routing, including actions outside the known tool names.
  if (/[，,。！？!?；;]|\.(?=\s)|https?:\/\//iu.test(fact)) return true;
  if (/(?:帮我|替我|麻烦你|请你|希望你|需要你|顺便|然后|接着|并且|同时|提醒我|发给|查一下|搜一下|查一查|搜一搜)/u.test(fact)) return true;
  if (/(?:请|并|再|也|给我|为我)\s*(?:联网|上网)?(?:查|搜|找|看|读|写|做|发|画|列|用|生成|创建|制作|打开|执行|安排|设置|提醒|展示|整理|推荐)/u.test(fact)
    || /(?:生成|创建|制作|做|画|写)(?:一?[张个份条封幅]|卡片)/u.test(fact)) return true;
  return /\b(?:please|can you|could you|would you|help me)\s/iu.test(fact)
    || /\b(?:then|and|also)\s+(?:search|look up|send|make|create|find|remind|draft|write|draw|generate|show|open|check|schedule|book|use|list|recommend)\b/iu.test(fact);
}

// The admission transaction handles member notes. Acknowledgement needs no tools.
// A simple "remember my preference" does not authorize publishing it in a
// card or sending it to a search service. Check the admitted input, not quotes,
// generated text or the previous turn. Leave compound requests alone.
async function isPrivateNote(api: HookApi, ctx: Context) {
  const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
  if (!run?.first || run.inputs.length !== 1) return false;
  const data = (await api.entry(KuloUserEntry, run.first, ctx))?.data;
  if (!data || data.attachments?.length || data.replyTo || data.agentDispatchIntent?.targets.length) return false;
  const raw = data.text.trim();
  if (raw.length > 240 || /[\r\n]/.test(raw)
    || !/^(?:(?:请帮我|请替我|请|麻烦|帮我|替我)?你?记(?:住|下|一下|录一下|录下来)|(?:please\s+)?remember\b)/iu.test(raw)) return false;
  const fact = preferenceInstruction(raw);
  // preferenceInstruction discards an exception such as "this time, search …".
  return !!fact && tidyPreference(raw).endsWith(fact) && /^(?:我|叫我|称呼我|my\s|i\s)/iu.test(fact)
    && !hasAdditionalRequest(fact);
}

const BASH_TIMEOUTS = { sandboxed: [60, 300], trusted: [120, 600] } as const;
const HOME_SENSITIVE = [
  ".ssh", ".gnupg", ".kube", ".aws", ".claude", ".codex", ".gemini", ".antigravity",
  ".grok", ".cursor", ".opencode", ".kiro", ".copilot", ".dsh", ".hermes", ".openclaw", ".pi",
] as const;
const REMOTE_CORE = [
  /(?:^|\/)(?:\.kulo-state|\.secure|\.kulo-env)(?:\/|$)/i,
  /(?:^|\/)\.kulo\/(?:connection|node-identity|cluster-membership|cluster-transition|peer)\.json$/i,
  /(?:^|\/)(?:kulo-state|kulo|assistant|memory|tool-archive)\.sqlite(?:-wal|-shm|-journal|\.(?:failover-paused|redaction-pending))?$/i,
  /(?:^|\/)(?:connection-vault\.json|vault-envelope\.enc|sync-key\.enc|kulo-runtime-owner\.sqlite(?:-wal|-shm)?|hub-owner\.sqlite(?:-wal|-shm)?|runtime-token)$/i,
] as const;

export function safeCanonicalPath(v: string) { try { return canonicalExecutionPath(v); } catch { return path.resolve(v); } }
const withinResolved = (c: string, d: string) => {
  if (!d) return false;
  const r = path.relative(path.resolve(d), path.resolve(c));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};
export const isInsideCanonicalDir = (c: string, d: string) => Boolean(d) && withinResolved(safeCanonicalPath(c), safeCanonicalPath(d));
export const isRemoteKuloCorePath = (c: string) => REMOTE_CORE.some((re) => re.test(c.replace(/\\/g, "/")));

export interface ProtectedPathCheckerConfig {
  stateDir: string; mainWorkspaceDir: string; defaultIdentityDir: string;
  extraProtectedPaths?: readonly string[]; getLiveIdentityDir: () => string;
  getExecutionTrustMode?: () => ExecutionTrustMode;
}

export function createProtectedOrchestratorPathChecker(cfg: ProtectedPathCheckerConfig) {
  const stateDir = safeCanonicalPath(cfg.stateDir);
  const mainWs = safeCanonicalPath(cfg.mainWorkspaceDir);
  const mainInState = mainWs !== stateDir && withinResolved(mainWs, stateDir);
  const homeSens = HOME_SENSITIVE.map((n) => safeCanonicalPath(path.join(os.homedir(), n)));
  const extra = (cfg.extraProtectedPaths ?? []).map((p) => safeCanonicalPath(path.resolve(p)));
  const coreState = KULO_CORE_STATE_SENSITIVE_NAMES.map((n) => safeCanonicalPath(path.join(cfg.stateDir, n)));

  return (candidate: string, opts?: { forceSandboxed?: boolean }): string | undefined => {
    const trusted = !opts?.forceSandboxed && cfg.getExecutionTrustMode?.() === "trusted";
    const canon = safeCanonicalPath(candidate);
    if (!trusted && (isApplicationPrivatePath(candidate) || isApplicationPrivatePath(canon))) return "请通过已授权的消息或邮件应用读取内容。";
    if (withinResolved(canon, safeCanonicalPath(cfg.getLiveIdentityDir())) || withinResolved(canon, safeCanonicalPath(cfg.defaultIdentityDir))) {
      return "禁止直接读写私有身份目录。请用 kulo_soul_read 读取，SOUL.md 变更用 kulo_soul_propose 提议。";
    }
    const inMain = mainInState && withinResolved(canon, mainWs);
    if (trusted) {
      if (!inMain && (coreState.some((t) => withinResolved(canon, t)) || extra.some((d) => withinResolved(canon, d)))) {
        return "禁止经由文件工具直接读写 Kulo 运行时核心状态库或凭据目录。";
      }
      return undefined;
    }
    if ((withinResolved(canon, stateDir) && !inMain) || extra.some((d) => withinResolved(canon, d))) return "主脑沙箱禁止直接访问 Kulo 状态库或凭据目录。";
    if (canon === safeCanonicalPath(path.resolve(".env")) || homeSens.some((d) => withinResolved(canon, d))) return "主脑沙箱禁止直接访问敏感密钥或凭据路径。";
    return undefined;
  };
}

export interface ChatToolBindingRequest {
  cid: number; tid: number; environment?: string; topic?: { targetDeviceId?: string };
  operation: "bash" | "read" | "write" | "edit"; project?: ProjectRecord; activeSettings: boolean;
}

export interface OrchestratorCodingGuardDeps extends ProtectedPathCheckerConfig {
  getHarness: () => Pick<Harness, "abortTask">;
  envManager: Pick<EnvManager, "localEnvId" | "isLocalEnv">; redact: (text: string) => string;
  assertChatReadTarget: (request: ChatToolBindingRequest, ctx: Context) => Promise<{ env?: ExecutionEnv; trusted: boolean } | void>;
  getProject: (projectId: string, ctx: Context) => Promise<ProjectRecord>;
}

function expandHomeToken(token: string, cwd?: string): string {
  const home = os.homedir();
  if (token === "~" || token === "$HOME" || token === "${HOME}") return home;
  if (token.startsWith("~/") || token.startsWith("~\\")) return path.join(home, token.slice(2));
  if (token.startsWith("$HOME/") || token.startsWith("$HOME\\")) return path.join(home, token.slice(6));
  if (token.startsWith("${HOME}/") || token.startsWith("${HOME}\\")) return path.join(home, token.slice(8));
  if (cwd) {
    if (token === "$PWD" || token === "${PWD}") return cwd;
    if (token.startsWith("$PWD/") || token.startsWith("$PWD\\")) return path.join(cwd, token.slice(5));
    if (token.startsWith("${PWD}/") || token.startsWith("${PWD}\\")) return path.join(cwd, token.slice(7));
  }
  return token;
}

const SHELL_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
const INLINE_SHELL_CMD_RE = /^(?:(?:\/[^\s/]+)*\/)?(?:ba|z|da|k|a)?sh$|^eval$/i;

function substituteVars(word: string, vars: ReadonlyMap<string, string>): string {
  let out = word;
  for (let pass = 0; pass < 3; pass++) {
    const next = out.replace(SHELL_VAR_RE, (full, br, bare) => vars.get((br ?? bare) as string) ?? full);
    if (next === out) break;
    out = next;
  }
  return out;
}

function expandSimpleBraces(word: string): string[] {
  const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(word);
  if (!m || !m[2]!.includes(",")) return [word];
  const parts = m[2]!.split(",").slice(0, 16);
  return parts.map((p) => `${m[1]}${p}${m[3]}`);
}

interface ParsedShellSeg { words: string[]; subCommands: string[] }

function parseShellSegments(cmd: string): ParsedShellSeg[] {
  const segments: ParsedShellSeg[] = [];
  let words: string[] = [];
  let subCommands: string[] = [];
  let cur = "";
  let hasWord = false;
  const pushWord = () => { if (hasWord) { words.push(cur); cur = ""; hasWord = false; } };
  const pushSeg = () => { pushWord(); if (words.length || subCommands.length) { segments.push({ words, subCommands }); words = []; subCommands = []; } };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (ch === "'" || ch === '"') {
      hasWord = true;
      const q = ch;
      for (i++; i < cmd.length && cmd[i] !== q; i++) {
        if (q === '"' && cmd[i] === "\\" && i + 1 < cmd.length) {
          const nxt = cmd[i + 1]!;
          if ('"\\$`\n'.includes(nxt)) { if (nxt !== "\n") cur += nxt; i++; continue; }
        }
        if (q === '"' && ((cmd[i] === "$" && cmd[i + 1] === "(") || cmd[i] === "`")) {
          const start = i;
          if (cmd[i] === "`") {
            let j = i + 1;
            while (j < cmd.length && cmd[j] !== "`") j += cmd[j] === "\\" ? 2 : 1;
            subCommands.push(cmd.slice(i + 1, j));
            i = j;
          } else {
            let j = i + 2, depth = 1;
            while (j < cmd.length && depth > 0) {
              if (cmd[j] === "(") depth++;
              else if (cmd[j] === ")") depth--;
              j++;
            }
            subCommands.push(cmd.slice(start + 2, Math.max(start + 2, j - 1)));
            i = j - 1;
          }
          continue;
        }
        cur += cmd[i]!;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      hasWord = true;
      if (cmd[i + 1] !== "\n") cur += cmd[i + 1]!;
      i++;
      continue;
    }
    if ((ch === "$" && cmd[i + 1] === "(") || ch === "`") {
      hasWord = true;
      if (ch === "`") {
        let j = i + 1;
        while (j < cmd.length && cmd[j] !== "`") j += cmd[j] === "\\" ? 2 : 1;
        subCommands.push(cmd.slice(i + 1, j));
        i = j;
      } else {
        let j = i + 2, depth = 1;
        while (j < cmd.length && depth > 0) {
          if (cmd[j] === "(") depth++;
          else if (cmd[j] === ")") depth--;
          j++;
        }
        subCommands.push(cmd.slice(i + 2, Math.max(i + 2, j - 1)));
        i = j - 1;
      }
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      if ((ch === "&" || ch === "|") && cmd[i + 1] === ch) i++;
      else if (ch === "|" && cmd[i + 1] === "&") i++;
      pushSeg();
      continue;
    }
    if (ch === "<" || ch === ">" || ch === "(" || ch === ")") {
      pushWord();
      if ((ch === "<" || ch === ">") && cmd[i + 1] === ch) i++;
      continue;
    }
    if (/\s/u.test(ch)) { pushWord(); continue; }
    hasWord = true;
    cur += ch;
  }
  pushSeg();
  return segments;
}

interface ExtractedBashTarget { token: string; baseDir: string }

const isBashPathLike = (t: string): boolean => Boolean(
  t && (
    t.includes("/") || t.includes("\\") || t === "~" || t === "$HOME" || t === "${HOME}"
    || t === "$PWD" || t === "${PWD}" || t === "." || t === ".." || t === ".env"
    || HOME_SENSITIVE.includes(t as typeof HOME_SENSITIVE[number])
    || KULO_CORE_STATE_SENSITIVE_NAMES.includes(t as typeof KULO_CORE_STATE_SENSITIVE_NAMES[number])
    || isRemoteKuloCorePath(t)
  ),
);

function collectBashTargets(
  cmd: string,
  initialCwd: string,
  wsDir: string,
  vars: Map<string, string>,
  depth: number,
  out: ExtractedBashTarget[],
): void {
  if (depth > 4 || !cmd.trim()) return;
  let curDir = initialCwd;
  for (const seg of parseShellSegments(cmd)) {
    for (const sub of seg.subCommands) collectBashTargets(sub, curDir, wsDir, new Map(vars), depth + 1, out);
    const words = seg.words;
    let idx = 0;
    while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx]!)) {
      const w = words[idx++]!;
      const eq = w.indexOf("=");
      const key = w.slice(0, eq);
      const rawVal = w.slice(eq + 1);
      const subVal = expandHomeToken(substituteVars(rawVal, vars), curDir);
      vars.set(key, subVal);
      for (const b of expandSimpleBraces(subVal)) {
        if (isBashPathLike(b) || isBashPathLike(rawVal)) out.push({ token: b, baseDir: curDir });
      }
    }
    const escapedWs = !withinResolved(curDir, wsDir);
    if (idx < words.length && (words[idx] === "cd" || words[idx] === "pushd")) {
      const arg = words[idx + 1] && !words[idx + 1]!.startsWith("-") ? words[idx + 1]! : "~";
      const nextRaw = expandHomeToken(substituteVars(arg, vars), curDir);
      const nextDir = path.resolve(curDir, nextRaw);
      if (isBashPathLike(nextRaw) || escapedWs || !withinResolved(nextDir, wsDir)) {
        out.push({ token: nextRaw, baseDir: curDir });
      }
      curDir = nextDir;
    }
    if (idx < words.length && INLINE_SHELL_CMD_RE.test(words[idx]!)) {
      for (let k = idx + 1; k < words.length; k++) {
        if (!words[k]!.startsWith("-")) collectBashTargets(words[k]!, curDir, wsDir, new Map(vars), depth + 1, out);
      }
    }
    const segWords = words.slice(idx);
    for (let pos = 0; pos < segWords.length; pos++) {
      const rawWord = segWords[pos]!;
      if (!rawWord || (rawWord.startsWith("-") && !rawWord.includes("="))) continue;
      const cand = rawWord.includes("=") && rawWord.startsWith("-") ? rawWord.slice(rawWord.indexOf("=") + 1) : rawWord;
      const expanded = substituteVars(cand, vars);
      for (const variant of expandSimpleBraces(expanded)) {
        const exp = expandHomeToken(variant, curDir);
        if (isBashPathLike(variant) || isBashPathLike(exp) || (pos > 0 && escapedWs)) {
          out.push({ token: exp, baseDir: curDir });
          if (curDir !== wsDir && (isBashPathLike(variant) || isBashPathLike(exp))) {
            out.push({ token: expandHomeToken(variant, wsDir), baseDir: wsDir });
          }
        }
      }
    }
  }
}

function extractCommandPathTargets(cmd: string, wsDir: string): ExtractedBashTarget[] {
  const vars = new Map<string, string>([["HOME", os.homedir()], ["PWD", wsDir]]);
  const out: ExtractedBashTarget[] = [];
  collectBashTargets(cmd, wsDir, wsDir, vars, 0, out);
  return out;
}

const previewBlockedTools = new Set(["write", "edit", "bash", "kulo_apply_staged_changes", "kulo_publish_asset"]);

export function createOrchestratorCodingGuardExtension(d: OrchestratorCodingGuardDeps) {
  const checkProtected = createProtectedOrchestratorPathChecker(d);
  const redactErr = (e: unknown) => toolErrorResult(d.redact(e instanceof Error ? e.message : String(e)));

  const wrapTool = (name: "read" | "write" | "edit" | "bash") => ({
    kind: "tool" as const,
    tool: name,
    wrap: (tool: ToolRegistration): ToolRegistration => ({
      ...tool,
      execute: async (args, api, ctx) => {
        const [st, sets] = await Promise.all([api.snapshot(S.KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx)]);
        const activeSet = isActiveSettingsConversation(api.conversationId, sets);
        if (!S.isOrchestratorConversation(api.conversationId, st) && !activeSet) return tool.execute(args, api, ctx);
        if (activeSet && name !== "read") return toolErrorResult("设置助手仅支持只读读取操作。");
        const tid = activeSet ? undefined : (st?.conversationToTopic?.[String(api.conversationId)] ?? "root");
        const topic = tid ? st?.topics?.[tid] : undefined;
        if (topic?.deletedAt) return toolErrorResult("会话已删除。");

        let proj: ProjectRecord | undefined;
        let trusted = false;
        try {
          if (topic?.projectId) proj = await d.getProject(topic.projectId, ctx);
          const binding = await d.assertChatReadTarget({
            cid: +api.conversationId, tid: +api.taskId, environment: api.env?.id, topic, operation: name, project: proj, activeSettings: activeSet,
          }, ctx);
          if (binding?.env) api = { ...api, env: binding.env };
          trusted = !activeSet && (binding?.trusted ?? d.getExecutionTrustMode?.() === "trusted");
        } catch (e) {
          if (e instanceof ProjectError && (e.code === "command_device_mismatch" || e.code === "read_device_mismatch")) {
            const guidance = e.details?.guidance;
            return { ...toolErrorResult(d.redact(e.message), { code: e.code }),
              details: { code: e.code, ...(guidance && { guidance }) } };
          }
          if (e instanceof ProjectError) return toolErrorResult(d.redact(e.message), { code: e.code });
          return redactErr(e);
        }

        const wsDir = proj?.workspaceDir ?? api.env?.cwd ?? d.mainWorkspaceDir;
        const localId = d.envManager.localEnvId;
        const targetEnvId = proj?.deviceId ?? (api.env ? commandEnvironmentDeviceId(api.env.id, localId) : localId);
        if (!targetEnvId) return toolErrorResult("无法核实当前执行设备，未执行。");
        const isLocal = d.envManager.isLocalEnv(targetEnvId);
        const tickets = Object.values(st?.tickets ?? {});

        // A directory can be locked by work from a different conversation.
        const lockNotice = "此目录有任务持有写锁。请等待写锁释放，或检查本会话中的任务进度。";
        const checkLock = (targetPath: string) => {
          const probe = { envId: targetEnvId, workspaceDir: isLocal ? safeCanonicalPath(targetPath) : targetPath, readOnly: false } as TicketRecord;
          const hit = tickets.find((t) =>
            S.isTicketHoldingWriteLock(t) && S.ticketsShareWriteScope(probe, isLocal && d.envManager.isLocalEnv(t.envId) && t.workspaceDir ? { ...t, workspaceDir: safeCanonicalPath(t.workspaceDir) } : t),
          );
          return hit ? lockNotice : undefined;
        };

        if (name !== "bash") {
          const raw = String((args as { path?: unknown })?.path ?? "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu, " ").replace(/^@/u, "");
          const normalizedRaw = isLocal ? expandHomeToken(raw, wsDir) : raw;
          let abs: string;
          try { abs = api.env ? getOrThrow(await api.env.absolutePath(normalizedRaw, ctx)) : path.resolve(wsDir, normalizedRaw); } catch (e) { return redactErr(e); }
          const scoped = isScopedWorkspace(st, Number(api.conversationId));
          if (scoped) {
            const doc = await api.snapshot(KuloProjectsDoc, ctx);
            const allowed = Object.values(doc?.projects ?? {}).some(p => isLocal && !p.deletedAt && d.envManager.isLocalEnv(p.deviceId)
              && workspaceProjectAllowed(topic, p) && isInsideCanonicalDir(abs, p.workspaceDir));
            if (!allowed) return toolErrorResult("请通过已关联目录访问文件。远端目录请通过 kulo_dispatch 指定已关联的 project_id 自办。");
          }
          if (isLocal) {
            const b = checkProtected(abs, { forceSandboxed: !trusted || scoped });
            if (b) return toolErrorResult(b);
            if (isRemoteKuloCorePath(abs)) return toolErrorResult("禁止直接读取或修改 Kulo 核心运行状态、配置或加密凭据文件。");
          } else {
            const canon = api.env ? await api.env.canonicalPath(abs, ctx) : undefined;
            const rc = canon?.ok ? canon.value : abs;
            if (isRemoteKuloCorePath(rc) || isRemoteKuloCorePath(abs)) return toolErrorResult("禁止直接读取或修改远端设备的 Kulo 核心运行状态、配置或加密凭据文件。");
            if (!trusted && isApplicationPrivatePath(rc)) return toolErrorResult("请通过已授权的消息或邮件应用读取内容。");
          }
          if (name === "write" || name === "edit") {
            const c = checkLock(abs);
            if (c) return toolErrorResult(c);
          }
          return tool.execute(args, api, ctx);
        }

        const cmd = String((args as { command?: unknown })?.command ?? "");
        const floor = classifyShellSafetyFloor(cmd);
        if (floor.verdict === "block") return toolErrorResult(`主脑安全护栏拦截了毁灭性 Shell 命令（${floor.reason ?? "catastrophic"}）："${cmd.slice(0, 120)}"。`);
        const liveId = d.getLiveIdentityDir();
        if (
          (liveId && cmd.includes(liveId)) || (d.defaultIdentityDir && cmd.includes(d.defaultIdentityDir))
          || KULO_CORE_STATE_SENSITIVE_NAMES.some((n) => cmd.includes(path.join(d.stateDir, n)))
          || (!trusted && /\b(?:systemd-creds|secret-tool)\b/.test(cmd)) || /\.secure[/\\]linux-keystore\b/.test(cmd)
        ) return toolErrorResult("禁止通过 bash 直接访问私有身份目录或 Kulo 核心状态凭据文件。");
        for (const { token, baseDir } of extractCommandPathTargets(cmd, wsDir)) {
          if (isRemoteKuloCorePath(token)) {
            return toolErrorResult("禁止通过 bash 直接访问 Kulo 核心运行状态、数据库或凭据文件。");
          }
          if (!trusted && (path.posix.basename(token.replace(/\\/g, "/")) === ".env" || isApplicationPrivatePath(token))) {
            return toolErrorResult("主脑沙箱禁止通过 bash 直接访问敏感密钥或私有应用数据。");
          }
          if (isLocal) {
            const resolved = path.resolve(baseDir, token);
            const blocked = checkProtected(resolved, { forceSandboxed: !trusted });
            if (blocked) return toolErrorResult(blocked);
            if (isRemoteKuloCorePath(resolved)) {
              return toolErrorResult("禁止通过 bash 直接访问 Kulo 核心运行状态、数据库或凭据文件。");
            }
            const canonResolved = safeCanonicalPath(resolved);
            const hit = tickets.find((t) =>
              S.isTicketHoldingWriteLock(t) && t.workspaceDir && d.envManager.isLocalEnv(t.envId) && withinResolved(canonResolved, safeCanonicalPath(t.workspaceDir)),
            );
            if (hit) return toolErrorResult(lockNotice);
          }
        }
        const wsLock = checkLock(wsDir);
        if (wsLock) return toolErrorResult(wsLock);
        const locked = tickets.some((t) => {
          if (!S.isTicketHoldingWriteLock(t) || !t.workspaceDir || !(isLocal ? d.envManager.isLocalEnv(t.envId) : t.envId === targetEnvId)) return false;
          const ws = isLocal ? safeCanonicalPath(t.workspaceDir) : t.workspaceDir;
          return cmd.includes(t.workspaceDir) || (ws !== t.workspaceDir && cmd.includes(ws));
        });
        if (locked) return toolErrorResult(lockNotice);
        const [defT, maxT] = trusted ? BASH_TIMEOUTS.trusted : BASH_TIMEOUTS.sandboxed;
        const rawT = (args as { timeout?: unknown })?.timeout;
        const clamped = typeof rawT === "number" && Number.isFinite(rawT) && rawT > 0 ? Math.min(rawT, maxT) : defT;
        return tool.execute((rawT !== clamped ? { ...(args as Record<string, unknown>), timeout: clamped } : args) as never, api, ctx);
      },
    }),
  });

  return defineExtension({
    name: "kulo-orchestrator-guard",
    hooks: [createProactiveWakeBeforeToolHook(), hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const cid = Number(api.conversationId);
        const state = await api.snapshot(S.KuloStateDoc, ctx);
        const topic = workspaceTopic(state, cid);
        if ((!topic && state?.workspaceLanes?.[String(cid)]) || !workspaceSpeakerEnabled(state, topic)) {
          // Pi logs thrown hook errors and continues. Cancel the actual task
          // before a retry or a restored generation can contact the model.
          try { await d.getHarness().abortTask(api.taskId, ctx); }
          catch (e) { if (!ctx.abortSignal?.aborted) console.error("[WorkspaceAbort]", d.redact(String(e))); }
          return { messages: [] };
        }
        const scoped = isScopedWorkspace(state, cid);
        const direct = topic?.collaboration?.kind === "direct";
        const note = scoped && direct && await isPrivateNote(api, ctx);
        const mode = !note && S.isOrchestratorConversation(api.conversationId, state)
          ? await memberReplyMode(api, ctx, state) : undefined;
        if (!note && mode !== "declined") {
          // Filter only this request, including tools discovered mid-turn. The
          // execution check still applies to calls suggested by older context.
          const preview = mode === "preview";
          const group = scoped && !direct;
          if (!preview && !group) return;
          const speaker = state?.workspaceReplies?.[String(cid)]?.author.id;
          const hasProjects = !!(topic?.collaboration?.directories?.length || topic?.projectId);
          return { messages: messages.map(m => m.role === "system" && m.toolsAdded?.length
            ? { ...m, toolsAdded: m.toolsAdded.filter(tool =>
              (!preview || !previewBlockedTools.has(tool.name)) && (!group || workspaceToolAllowed(tool.name, hasProjects, topic, speaker))) }
            : m) };
        }
        // Mark only this request. Some providers can add search even when the
        // Agent was given no callable tools.
        const first = messages.findIndex(m => m.role === "system");
        return { messages: messages.map((m, i) => {
          if (m.role !== "system") return m;
          if (i !== first) return m.toolsAdded?.length ? { ...m, toolsAdded: [] } : m;
          return { ...m, toolsAdded: [], sections: { ...m.sections,
            ...(!note ? { kulo_staged_decision: "用户已拒绝应用，草稿已保留。仅用用户的语言简短确认结果，本次工作结束。" }
              : { kulo_private_note: "Private note. Acknowledge once in the user's language. Confirm only what the Member memory receipt for this message records. If absent, clarify without claiming a save. No tools, searches or cards." }),
          } };
        }) };
      },
    }), hook(ToolTask, {
      beforeTool: async (call, api, ctx) => {
        const state = await api.snapshot(S.KuloStateDoc, ctx);
        const cid = Number(api.conversationId);
        const topic = workspaceTopic(state, cid);
        if ((!topic && state?.workspaceLanes?.[String(cid)]) || !workspaceSpeakerEnabled(state, topic)) return { block: "该成员已关闭，无法继续使用工具。" };
        if (previewBlockedTools.has(call.name)
          && S.isOrchestratorConversation(api.conversationId, state) && await isPreviewRun(api, ctx, state)) {
          return { block: "本轮仅允许读取和文本预览，不能写文件、执行命令、应用改动或发送附件。" };
        }
        if (!isScopedWorkspace(state, cid)) {
          if (topic?.id !== "root" && (call.name === "kulo_service" || call.name === "kulo_evolve")) return { block: "当前会话未授权该工具。" };
          return;
        }
        const refs = topic?.collaboration?.directories;
        if (!workspaceToolAllowed(call.name, !!(refs?.length || topic?.projectId), topic, state?.workspaceReplies?.[String(cid)]?.author.id)) {
          return { block: "当前会话未授权该工具。" };
        }
        if (topic?.collaboration?.kind === "direct" && await isPrivateNote(api, ctx)) {
          return { block: "请只按本次私人笔记的保存回执回复，无回执勿宣称已保存，勿调用工具。" };
        }
        if (refs?.length) {
          const projects = await api.snapshot(KuloProjectsDoc, ctx);
          if (!projects) return { block: "关联目录不可用。" };
          try { workspaceDirectories(refs, projects); } catch (e) { return { block: d.redact(e instanceof Error ? e.message : "关联目录已变更。") }; }
        }
      },
    })],
    wraps: (["read", "write", "edit", "bash"] as const).map(wrapTool),
  });
}
