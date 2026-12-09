import os from "node:os";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { canonicalExecutionPath, isApplicationPrivatePath, KULO_CORE_STATE_SENSITIVE_NAMES, type EnvManager } from "@kulo/env";
import { classifyShellSafetyFloor, type ExecutionTrustMode, type ProjectRecord, type TicketRecord } from "@kulo/protocol";
import { createProactiveWakeBeforeToolHook } from "./assistant-proactive-guard.js";
import { toolErrorResult } from "./core/tool-helpers.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-assistant.js";
import * as S from "./state.js";

const BASH_TIMEOUTS = { sandboxed: [60, 300], trusted: [120, 600] } as const;
const HOME_SENSITIVE = [
  ".ssh", ".gnupg", ".kube", ".aws", ".claude", ".codex", ".gemini", ".antigravity",
  ".grok", ".cursor", ".opencode", ".kiro", ".copilot", ".dsh", ".hermes", ".openclaw",
] as const;
const REMOTE_CORE = [
  /(?:^|\/)(?:\.kulo-state|\.secure|\.kulo-env)(?:\/|$)/i,
  /(?:^|\/)\.kulo\/(?:connection|node-identity|cluster-membership|cluster-transition|peer)\.json$/i,
  /(?:^|\/)(?:kulo-state|kulo|assistant|memory)\.sqlite(?:-wal|-shm|\.(?:failover-paused|redaction-pending))?$/i,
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
  stateDir: string; mainWorkspaceDir: string; defaultIdentityDir: string; defaultMemoryAuthFile?: string;
  extraProtectedPaths?: readonly string[]; getLiveIdentityDir: () => string;
  getLiveMemoryAuthFile: () => string | undefined; getExecutionTrustMode?: () => ExecutionTrustMode;
}

export function createProtectedOrchestratorPathChecker(cfg: ProtectedPathCheckerConfig) {
  const stateDir = safeCanonicalPath(cfg.stateDir);
  const mainWs = safeCanonicalPath(cfg.mainWorkspaceDir);
  const mainInState = mainWs !== stateDir && withinResolved(mainWs, stateDir);
  const homeSens = HOME_SENSITIVE.map((n) => safeCanonicalPath(path.join(os.homedir(), n)));
  const extra = (cfg.extraProtectedPaths ?? []).map((p) => safeCanonicalPath(path.resolve(p)));
  const coreState = KULO_CORE_STATE_SENSITIVE_NAMES.map((n) => safeCanonicalPath(path.join(cfg.stateDir, n)));
  const canonOpt = (p?: string) => (p ? safeCanonicalPath(path.resolve(p)) : undefined);

  return (candidate: string, opts?: { forceSandboxed?: boolean }): string | undefined => {
    const trusted = !opts?.forceSandboxed && cfg.getExecutionTrustMode?.() === "trusted";
    const canon = safeCanonicalPath(candidate);
    if (!trusted && (isApplicationPrivatePath(candidate) || isApplicationPrivatePath(canon))) return "请通过已授权的消息或邮件应用读取内容。";
    if (withinResolved(canon, safeCanonicalPath(cfg.getLiveIdentityDir())) || withinResolved(canon, safeCanonicalPath(cfg.defaultIdentityDir))) {
      return "禁止直接读写私有身份目录；请使用 kulo_identity_read、kulo_identity_propose 或 kulo_relationship_update。";
    }
    const isAuth = canon === canonOpt(cfg.getLiveMemoryAuthFile()) || canon === canonOpt(cfg.defaultMemoryAuthFile);
    const inMain = mainInState && withinResolved(canon, mainWs);
    if (trusted) {
      if (!inMain && (coreState.some((t) => withinResolved(canon, t)) || extra.some((d) => withinResolved(canon, d)))) {
        return "禁止经由文件工具直接读写 Kulo 运行时核心状态库或凭据目录。";
      }
      return isAuth ? "禁止经由文件工具直接访问 Kulo 内部记忆认证文件。" : undefined;
    }
    if ((withinResolved(canon, stateDir) && !inMain) || extra.some((d) => withinResolved(canon, d))) return "主脑沙箱禁止直接访问 Kulo 状态库或凭据目录。";
    if (canon === safeCanonicalPath(path.resolve(".env")) || isAuth || homeSens.some((d) => withinResolved(canon, d))) return "主脑沙箱禁止直接访问敏感密钥或凭据路径。";
    return undefined;
  };
}

export interface OrchestratorCodingGuardDeps extends ProtectedPathCheckerConfig {
  envManager: Pick<EnvManager, "localEnvId" | "isLocalEnv">; redact: (text: string) => string;
  assertChatReadTarget: (convId: number, toolTaskId: number, envId: string | undefined, ctx: Context, topic?: { targetDeviceId?: string }) => Promise<void>;
  getProject: (projectId: string, ctx: Context) => Promise<ProjectRecord>;
  hasExternalWorkers?: () => boolean;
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
        try {
          await d.assertChatReadTarget(Number(api.conversationId), Number(api.taskId), api.env?.id, ctx, topic);
          if (topic?.projectId) proj = await d.getProject(topic.projectId, ctx);
        } catch (e) { return redactErr(e); }

        const wsDir = proj?.workspaceDir ?? api.env?.cwd ?? d.mainWorkspaceDir;
        const localId = d.envManager.localEnvId;
        const targetEnvId = proj?.deviceId ?? (api.env?.id === "node:local" ? localId : api.env?.id?.startsWith("pi-env:") ? api.env.id.slice(7) : localId);
        const isLocal = api.env?.id === "node:local" || d.envManager.isLocalEnv(targetEnvId);
        const trusted = !activeSet && d.getExecutionTrustMode?.() === "trusted";
        const enforceRedirectGuard = d.hasExternalWorkers ? d.hasExternalWorkers() !== false : true;
        const tickets = Object.values(st?.tickets ?? {});

        const checkLock = (targetPath: string) => {
          if (!enforceRedirectGuard) return undefined;
          const probe = { envId: targetEnvId, workspaceDir: isLocal ? safeCanonicalPath(targetPath) : targetPath, readOnly: false } as TicketRecord;
          const hit = tickets.find((t) =>
            S.isTicketHoldingWriteLock(t) && S.ticketsShareWriteScope(probe, isLocal && d.envManager.isLocalEnv(t.envId) && t.workspaceDir ? { ...t, workspaceDir: safeCanonicalPath(t.workspaceDir) } : t),
          );
          return hit ? `当前工作区正在由活跃工单 ${hit.id}（${hit.title}）持有写锁（运行中、待清理或待合并）；请勿在主脑争抢同一目录写锁，直接针对 ${hit.id} 调用 kulo_inspect_staged_diff / kulo_apply_staged_changes 处理待合并改动，或改用 kulo_steer('${hit.id}') 引导/等待其释放写锁。` : undefined;
        };

        if (name !== "bash") {
          const raw = String((args as { path?: unknown })?.path ?? "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu, " ").replace(/^@/u, "");
          const normalizedRaw = isLocal ? expandHomeToken(raw, wsDir) : raw;
          let abs: string;
          try { abs = api.env ? getOrThrow(await api.env.absolutePath(normalizedRaw, ctx)) : path.resolve(wsDir, normalizedRaw); } catch (e) { return redactErr(e); }
          if (isLocal) {
            const b = checkProtected(abs, { forceSandboxed: activeSet });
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
            const blocked = checkProtected(resolved, { forceSandboxed: activeSet });
            if (blocked) return toolErrorResult(blocked);
            if (isRemoteKuloCorePath(resolved)) {
              return toolErrorResult("禁止通过 bash 直接访问 Kulo 核心运行状态、数据库或凭据文件。");
            }
            if (enforceRedirectGuard) {
              const canonResolved = safeCanonicalPath(resolved);
              const hit = tickets.find((t) =>
                S.isTicketHoldingWriteLock(t) && t.workspaceDir && d.envManager.isLocalEnv(t.envId) && withinResolved(canonResolved, safeCanonicalPath(t.workspaceDir)),
              );
              if (hit) {
                return toolErrorResult(`目标工作区 ${hit.workspaceDir} 正在由活跃工单 ${hit.id}（${hit.title}）持有写锁；请勿在主脑争抢同一目录写锁，改用 kulo_steer('${hit.id}') 或等待其释放写锁。`);
              }
            }
          }
        }
        const wsLock = checkLock(wsDir);
        if (wsLock) return toolErrorResult(wsLock);
        const locked = enforceRedirectGuard
          ? tickets.find((t) => {
            if (!S.isTicketHoldingWriteLock(t) || !t.workspaceDir || !(isLocal ? d.envManager.isLocalEnv(t.envId) : t.envId === targetEnvId)) return false;
            const ws = isLocal ? safeCanonicalPath(t.workspaceDir) : t.workspaceDir;
            return cmd.includes(t.workspaceDir) || (ws !== t.workspaceDir && cmd.includes(ws));
          })
          : undefined;
        if (locked) return toolErrorResult(`目标工作区 ${locked.workspaceDir} 正在由活跃工单 ${locked.id}（${locked.title}）持有写锁；请勿在主脑争抢同一目录写锁，改用 kulo_steer('${locked.id}') 或等待其释放写锁。`);
        const [defT, maxT] = trusted ? BASH_TIMEOUTS.trusted : BASH_TIMEOUTS.sandboxed;
        const rawT = (args as { timeout?: unknown })?.timeout;
        const clamped = typeof rawT === "number" && Number.isFinite(rawT) && rawT > 0 ? Math.min(rawT, maxT) : defT;
        return tool.execute((rawT !== clamped ? { ...(args as Record<string, unknown>), timeout: clamped } : args) as never, api, ctx);
      },
    }),
  });

  return defineExtension({
    name: "kulo-orchestrator-guard",
    hooks: [createProactiveWakeBeforeToolHook()],
    wraps: (["read", "write", "edit", "bash"] as const).map(wrapTool),
  });
}
