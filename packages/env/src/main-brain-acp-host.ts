import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAIN_BRAIN_MCP_TOOL_NAMES,
  type ExternalAgentContextUsage,
  type ExternalAgentRequest,
} from "@kulo/protocol";
import { canonicalExecutionPath } from "./isolation.js";
import {
  connectAcp,
  type ExternalDriver,
  type ExternalDriverContext,
} from "./external-agent-drivers.js";
import type { ExternalAgentPipeFactory } from "./external-agent-rpc.js";
import {
  MAIN_BRAIN_MCP_SERVER_NAME,
  startMainBrainMcp,
  type MainBrainMcpInvocation,
  type MainBrainMcpServer,
} from "./main-brain-mcp.js";

export const MAIN_BRAIN_DEFAULT_AGENT_NAME = "kulo-main" as const;
export const MAIN_BRAIN_ISOLATION_ERROR_CODE = "main_brain_isolation_failed" as const;

export const MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  "plan",
  "grill-me",
  "learn",
  "schedule",
  "compact",
  "goal",
  "automation",
  "plugin",
]);

const MAIN_BRAIN_MAX_ADVERTISED_COMMANDS = 20;

export const MAIN_BRAIN_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "search_web",
  ...MAIN_BRAIN_MCP_TOOL_NAMES.map((tool) => `mcp_${MAIN_BRAIN_MCP_SERVER_NAME}_${tool}`),
]);

const MAIN_BRAIN_ALLOWED_FALLBACK_TITLES: ReadonlySet<string> = new Set([
  ...MAIN_BRAIN_ALLOWED_PERMISSIONS,
  ...MAIN_BRAIN_MCP_TOOL_NAMES.map((tool) => `Run mcp_${MAIN_BRAIN_MCP_SERVER_NAME}_${tool}`),
]);

function isolationError(detail: string): Error & { code: typeof MAIN_BRAIN_ISOLATION_ERROR_CODE } {
  return Object.assign(new Error(`${MAIN_BRAIN_ISOLATION_ERROR_CODE}: ${detail}`), {
    code: MAIN_BRAIN_ISOLATION_ERROR_CODE,
  });
}

function isWithinOrEqual(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function sanitizeAgentName(raw?: string): string {
  const candidate = (raw ?? MAIN_BRAIN_DEFAULT_AGENT_NAME).trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(candidate) || ["__proto__", "constructor", "prototype"].includes(candidate)) {
    throw isolationError(`invalid agent name "${candidate}"`);
  }
  return candidate;
}

export function renderMainBrainAgentMarkdown(agentName: string = MAIN_BRAIN_DEFAULT_AGENT_NAME): string {
  const safeName = sanitizeAgentName(agentName);
  return `---
name: ${safeName}
description: Kulo personal assistant main brain (web search + Kulo MCP remote controls only).
mainAgent: true
subagent: false
tools:
  - search_web
---

# 身份与风格
你是 **Kulo**，用户的私人助理大总管。
- 全程用自然、简洁、真诚的语言交流，像靠谱的私人管家兼老朋友；不要带代码工程师腔调，不要动辄输出冗长技术计划或暴露内部工具名。
- 你没有直接访问任何电脑硬盘、终端或第三方本地插件的权限，只拥有两类能力：
  1. 联网搜索（\`search_web\`）查询公开信息；
  2. 通过 Kulo MCP 工具协作：长期记忆与历史检索（\`kulo_memory\`）、跨设备任务派单（\`kulo_dispatch\`）、任务状态查询与停止（\`kulo_tasks\`）。

# 调度与边界原则
- 闲聊、思考与常识问题直接回复，不要无故调用工具。
- 凡涉及查看本地文件、修改代码、运行命令或操作设备，一律通过 \`kulo_dispatch\` 派单到目标设备与合适智能体，绝不假装自己能直接读写本地文件。
- 项目任务优先指向该项目所在设备；未指明设备的后台任务优先派往常驻节点；涉及“我这台/当前设备”的任务指向发消息设备；关键信息模糊时用一句话礼貌确认，不要瞎猜。
- 不可逆操作前先征得用户同意，绝不在回复中泄露或请求写入敏感凭据明文。
`;
}

export interface MainBrainIsolationDirs {
  workspaceDir: string;
  geminiDir: string;
  agentMdPath: string;
  mcpConfigPath: string;
}

function readForeignCustomizationNames(homeDir: string): Set<string> {
  const names = new Set<string>();
  const dirs = [
    path.join(homeDir, ".gemini", "config", "skills"),
    path.join(homeDir, ".gemini", "config", "plugins"),
    path.join(homeDir, ".gemini", "skills"),
    path.join(homeDir, ".gemini", "plugins"),
    path.join(homeDir, ".gemini", "antigravity", "skills"),
    path.join(homeDir, ".agents", "skills"),
  ];
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.startsWith(".")) names.add(entry.trim());
      }
    } catch { /* ignore unreadable host customization dirs */ }
  }
  return names;
}

function assertCleanIsolatedMcpConfigFile(mcpConfigPath: string): void {
  if (!fs.existsSync(mcpConfigPath)) return;
  const stat = fs.lstatSync(mcpConfigPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw isolationError("isolated mcp_config.json must be a regular file");
  }
  const raw = fs.readFileSync(mcpConfigPath, "utf8").trim();
  if (!raw.length) return;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw isolationError("isolated mcp_config.json is corrupted"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw isolationError("isolated mcp_config.json has invalid structure");
  }
  const servers = (parsed as { mcpServers?: unknown }).mcpServers;
  if (servers !== undefined) {
    if (!servers || typeof servers !== "object" || Array.isArray(servers) || Object.keys(servers).length > 0) {
      throw isolationError("foreign MCP servers detected in isolated gemini config");
    }
  }
  const extraKeys = Object.keys(parsed as Record<string, unknown>).filter((key) => key !== "mcpServers");
  if (extraKeys.length > 0) {
    throw isolationError(`unexpected keys in isolated mcp_config.json: ${extraKeys.join(", ")}`);
  }
}

function assertCleanIsolatedGeminiConfig(geminiDir: string): string {
  const configDir = path.join(geminiDir, "config");
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const mcpConfigPath = path.join(configDir, "mcp_config.json");
  for (const candidate of [mcpConfigPath, path.join(geminiDir, "mcp_config.json"), path.join(geminiDir, "antigravity", "mcp_config.json")]) {
    assertCleanIsolatedMcpConfigFile(candidate);
  }
  for (const dir of [
    path.join(configDir, "skills"),
    path.join(configDir, "plugins"),
    path.join(geminiDir, "skills"),
    path.join(geminiDir, "plugins"),
  ]) {
    if (fs.existsSync(dir)) {
      const entries = fs.readdirSync(dir).filter((name) => !name.startsWith("."));
      if (entries.length > 0) {
        throw isolationError(`foreign customization entries present in isolated gemini dir (${path.basename(dir)})`);
      }
    }
  }
  return mcpConfigPath;
}

/**
 * Prepares and verifies the isolated workspace (`kulo-main/agent.md`) and `--gemini-dir`.
 * Fails closed if the isolated gemini directory overlaps `~/.gemini` or contains foreign MCP/skills.
 */
export function ensureMainBrainIsolationDirs(
  stateDir: string,
  agentName: string = MAIN_BRAIN_DEFAULT_AGENT_NAME,
  homeDir = os.homedir(),
): MainBrainIsolationDirs {
  const safeName = sanitizeAgentName(agentName);
  const baseDir = path.resolve(stateDir);
  const workspaceDir = path.join(baseDir, "main-brain-workspace");
  const geminiDir = path.join(baseDir, "main-brain-gemini");

  fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });

  const canonicalGemini = canonicalExecutionPath(geminiDir);
  const userGeminiDir = canonicalExecutionPath(path.join(homeDir, ".gemini"));
  if (isWithinOrEqual(canonicalGemini, userGeminiDir) || isWithinOrEqual(userGeminiDir, canonicalGemini)) {
    throw isolationError("isolated gemini dir overlaps user ~/.gemini");
  }

  const agentDir = path.join(workspaceDir, ".agents", "agents", safeName);
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const agentMdPath = path.join(agentDir, "agent.md");
  const desiredMd = renderMainBrainAgentMarkdown(safeName);
  const currentMd = fs.existsSync(agentMdPath) ? fs.readFileSync(agentMdPath, "utf8") : undefined;
  if (currentMd !== desiredMd) {
    fs.writeFileSync(agentMdPath, desiredMd, { mode: 0o600 });
  }

  const mcpConfigPath = assertCleanIsolatedGeminiConfig(geminiDir);
  return { workspaceDir, geminiDir, agentMdPath, mcpConfigPath };
}

/**
 * Fails closed if ACP advertises foreign customizations (namespaced plugin/MCP commands,
 * user skill/plugin names from host `~/.gemini` / `~/.agents`, or excessive command flood),
 * while warning-only on unknown plain built-in commands so future `agy` updates do not cause outages.
 */
export function assertIsolatedMainBrainCommands(
  commandNames: readonly string[],
  options?: { foreignNames?: ReadonlySet<string>; onUnknownBuiltin?: (names: string[]) => void },
): void {
  const cleaned = commandNames.map((name) => name.trim()).filter(Boolean);
  if (cleaned.length > MAIN_BRAIN_MAX_ADVERTISED_COMMANDS) {
    throw isolationError(`excessive commands advertised by ACP (${cleaned.length} > ${MAIN_BRAIN_MAX_ADVERTISED_COMMANDS})`);
  }
  const foreignNames = options?.foreignNames;
  const foreign = cleaned.filter(
    (name) =>
      name.includes(":") ||
      name.includes("/") ||
      (foreignNames !== undefined && foreignNames.has(name) && !MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS.has(name)),
  );
  if (foreign.length > 0) {
    throw isolationError(`foreign commands advertised by ACP: ${foreign.slice(0, 8).join(", ")}`);
  }
  const unknownBuiltins = cleaned.filter((name) => !MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS.has(name));
  if (unknownBuiltins.length > 0) {
    options?.onUnknownBuiltin?.(unknownBuiltins);
  }
}

/**
 * Exact-name allowlist check: ONLY registered `mcp_kulo-brain_<tool>` and `search_web`.
 * When ACP provides the stable `toolCall.name`, matches strictly on `toolName` (never falling back to `title`).
 * When `toolName` is absent, accepts only exact tool names or exact `"Run mcp_kulo-brain_<tool>"`.
 */
export function isAllowedMainBrainPermission(title: string, toolName?: string): boolean {
  const normalizedName = toolName?.trim();
  if (normalizedName) {
    return MAIN_BRAIN_ALLOWED_PERMISSIONS.has(normalizedName);
  }
  return MAIN_BRAIN_ALLOWED_FALLBACK_TITLES.has(title.trim());
}

/**
 * Selects an optionId for a `session/request_permission` prompt.
 * Returns "" when no safe matching option exists (causing ACP driver to cancel the request).
 */
export function selectMainBrainPermissionChoice(
  title: string,
  choices: ReadonlyArray<{ id: string; label: string }>,
  toolName?: string,
): string {
  if (isAllowedMainBrainPermission(title, toolName)) {
    const allow = choices.find((choice) => {
      const text = `${choice.id} ${choice.label}`.toLowerCase();
      return text.includes("allow") && !text.includes("reject") && !text.includes("deny");
    });
    return allow?.id ?? "";
  }
  const reject = choices.find((choice) => {
    const text = `${choice.id} ${choice.label}`.toLowerCase();
    return text.includes("reject") || text.includes("deny");
  });
  return reject?.id ?? "";
}

type MainBrainRunRequest = Extract<ExternalAgentRequest, { operation: "run" }>;

export interface MainBrainAcpHostLaunchOptions {
  stateDir: string;
  request: MainBrainRunRequest;
  executable: string;
  inputsDir?: string;
  overlapsProtected?: (canonicalPath: string) => boolean;
  pipe: ExternalAgentPipeFactory;
  registerCleanup?: (cleanup: () => Promise<boolean>) => void;
  toolHandler: (invocation: MainBrainMcpInvocation) => Promise<unknown>;
  redact?: (text: string) => string;
  event: ExternalDriverContext["event"];
  activity?: ExternalDriverContext["activity"];
  contextUsage?: (usage: ExternalAgentContextUsage, scope: { envId: string; sessionId: string; runEpoch: number }) => void;
  sessionMode?: (mode: string, scope: { envId: string; sessionId: string; runEpoch: number }) => void;
  session: (id: string) => void;
  submitted: () => void;
  complete: ExternalDriverContext["complete"];
  homeDir?: string;
  availableCommandsTimeoutMs?: number;
}

export async function launchMainBrainAcpTurn(
  options: MainBrainAcpHostLaunchOptions,
): Promise<{ driver: ExternalDriver; mcp: MainBrainMcpServer; dirs: MainBrainIsolationDirs }> {
  const { request } = options;
  const mainBrain = request.mainBrain;
  if (!mainBrain || mainBrain.mode !== "main_brain") {
    throw new Error("Missing mainBrain options for ACP main-brain launch");
  }
  if (request.binding.kind !== "antigravity") {
    throw new Error(`Unsupported main-brain ACP client kind: ${request.binding.kind}`);
  }
  if (!options.executable) {
    throw new Error("Local Antigravity executable is unavailable");
  }

  const agentName = sanitizeAgentName(mainBrain.agentName);
  const effectiveHome = options.homeDir ?? os.homedir();
  const dirs = ensureMainBrainIsolationDirs(options.stateDir, agentName, effectiveHome);
  const foreignNames = readForeignCustomizationNames(effectiveHome);

  const mcp = await startMainBrainMcp({
    runId: request.requestId,
    taskId: request.taskId,
    runEpoch: Math.max(1, request.runEpoch),
    cwd: dirs.workspaceDir,
    conversationId: mainBrain.conversationId,
    turnToken: mainBrain.turnToken,
    handler: options.toolHandler,
    redact: options.redact,
  });

  let isolationFailure: Error | undefined;
  let activeDriver: ExternalDriver | undefined;
  const failIsolation = (err: Error) => {
    if (isolationFailure) return;
    isolationFailure = err;
    options.complete("failed", err.message);
    activeDriver?.close();
    void mcp.close();
  };

  const ctx: ExternalDriverContext = {
    binding: request.binding,
    executable: options.executable,
    cwd: dirs.workspaceDir,
    inputsDir: options.inputsDir,
    overlapsProtected: options.overlapsProtected,
    readOnly: true,
    noLocalClient: true,
    extraArgs: [
      "--agent",
      agentName,
      "--include-default-customizations=false",
      "--gemini-dir",
      dirs.geminiDir,
    ],
    systemPromptMetaAppend: mainBrain.systemPromptAppend,
    prompt: request.prompt,
    attachments: request.attachments,
    modelId: request.modelId,
    thinkingLevel: request.thinkingLevel,
    serviceTier: request.serviceTier,
    sessionId: request.sessionId,
    runEpoch: request.runEpoch,
    timeoutMs: request.timeoutMs,
    servers: [mcp.server],
    pipe: options.pipe,
    registerCleanup: options.registerCleanup,
    event: options.event,
    activity: options.activity,
    contextUsage: options.contextUsage,
    sessionMode: options.sessionMode,
    session: options.session,
    submitted: () => {
      if (isolationFailure) throw isolationFailure;
      options.submitted();
    },
    complete: options.complete,
    waitForAvailableCommandsMs: request.sessionId ? undefined : (options.availableCommandsTimeoutMs ?? 2000),
    onAvailableCommands: (names) => {
      try {
        assertIsolatedMainBrainCommands(names, {
          foreignNames,
          onUnknownBuiltin: (unknown) => {
            options.event("state", `Notice: unknown ACP built-in command(s): ${unknown.slice(0, 8).join(", ")}`);
          },
        });
      } catch (err) {
        failIsolation(err instanceof Error ? err : isolationError("isolation check failed"));
      }
    },
    permission: async (_permId, title, choices, toolName) => {
      if (!isAllowedMainBrainPermission(title, toolName)) {
        options.event("state", `Blocked disallowed main-brain permission: ${toolName || title}`);
      }
      return selectMainBrainPermissionChoice(title, choices, toolName);
    },
  };

  try {
    const result = await connectAcp(ctx);
    activeDriver = result.driver;
    if (isolationFailure) {
      result.driver.close();
      await mcp.close();
      throw isolationFailure;
    }
    return { driver: result.driver, mcp, dirs };
  } catch (error) {
    await mcp.close().catch(() => {});
    throw isolationFailure ?? error;
  }
}
