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
const HOME_SENSITIVE = [".ssh", ".gnupg", ".kube", ".aws", ".claude", ".codex", ".gemini", ".antigravity", ".grok", ".cursor", ".opencode", ".kiro", ".copilot", ".dsh"] as const;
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

function expandHomeToken(token: string): string {
  if (token === "~" || token === "$HOME" || token === "${HOME}") return os.homedir();
  if (token.startsWith("~/") || token.startsWith("~\\")) return path.join(os.homedir(), token.slice(2));
  if (token.startsWith("$HOME/") || token.startsWith("$HOME\\")) return path.join(os.homedir(), token.slice(6));
  if (token.startsWith("${HOME}/") || token.startsWith("${HOME}\\")) return path.join(os.homedir(), token.slice(8));
  return token;
}

function extractCommandPathTokens(cmd: string): string[] {
  return cmd
    .split(/[\s"'`<>;|&()=]+/u)
    .map((t) => t.trim())
    .filter((t) => Boolean(t && !t.startsWith("-") && (
      t.includes("/") || t.includes("\\") || t === "~" || t === "$HOME" || t === "${HOME}" || t === ".env"
      || HOME_SENSITIVE.includes(t as typeof HOME_SENSITIVE[number])
      || KULO_CORE_STATE_SENSITIVE_NAMES.includes(t as typeof KULO_CORE_STATE_SENSITIVE_NAMES[number])
      || isRemoteKuloCorePath(t)
    )));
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
          let abs: string;
          try { abs = api.env ? getOrThrow(await api.env.absolutePath(raw, ctx)) : path.resolve(wsDir, expandHomeToken(raw)); } catch (e) { return redactErr(e); }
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
        for (const tok of extractCommandPathTokens(cmd)) {
          const expanded = expandHomeToken(tok);
          if (isRemoteKuloCorePath(expanded) || isRemoteKuloCorePath(tok)) {
            return toolErrorResult("禁止通过 bash 直接访问 Kulo 核心运行状态、数据库或凭据文件。");
          }
          if (!trusted && (path.posix.basename(expanded.replace(/\\/g, "/")) === ".env" || isApplicationPrivatePath(expanded))) {
            return toolErrorResult("主脑沙箱禁止通过 bash 直接访问敏感密钥或私有应用数据。");
          }
          if (isLocal) {
            const resolved = path.resolve(wsDir, expanded);
            const blocked = checkProtected(resolved, { forceSandboxed: activeSet });
            if (blocked) return toolErrorResult(blocked);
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
