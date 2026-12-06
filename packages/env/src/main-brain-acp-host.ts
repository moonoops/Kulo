import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAIN_BRAIN_MCP_TOOL_NAMES, type ExternalAgentRequest } from "@kulo/protocol";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { ensurePrivateDir, isWithinCanonicalDir as within } from "./platform-fs.js";
import { connectAcp, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { FORBIDDEN, isObj } from "./external-agent-rpc.js";
import { MAIN_BRAIN_MCP_SERVER_NAME, startMainBrainMcp, type MainBrainMcpInvocation, type MainBrainMcpServer } from "./loopback-mcp-server.js";

export const MAIN_BRAIN_DEFAULT_AGENT_NAME = "kulo-main" as const;
export const MAIN_BRAIN_ISOLATION_ERROR_CODE = "main_brain_isolation_failed" as const;
export const MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS: ReadonlySet<string> = new Set(
  "plan grill-me learn schedule compact goal automation plugin".split(" "),
);
export const MAIN_BRAIN_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "search_web", ...MAIN_BRAIN_MCP_TOOL_NAMES.map((t) => `mcp_${MAIN_BRAIN_MCP_SERVER_NAME}_${t}`),
]);
const FALLBACK_TITLES: ReadonlySet<string> = new Set([
  ...MAIN_BRAIN_ALLOWED_PERMISSIONS, ...MAIN_BRAIN_MCP_TOOL_NAMES.map((t) => `Run mcp_${MAIN_BRAIN_MCP_SERVER_NAME}_${t}`),
]);
const FOREIGN_DIRS = [
  ".gemini/config/skills", ".gemini/config/plugins", ".gemini/skills",
  ".gemini/plugins", ".gemini/antigravity/skills", ".agents/skills",
];
const isoErr = (d: string) =>
  Object.assign(new Error(`${MAIN_BRAIN_ISOLATION_ERROR_CODE}: ${d}`), { code: MAIN_BRAIN_ISOLATION_ERROR_CODE });

function sanitizeAgentName(raw?: string): string {
  const c = (raw ?? MAIN_BRAIN_DEFAULT_AGENT_NAME).trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(c) || FORBIDDEN.has(c)) throw isoErr(`invalid agent "${c}"`);
  return c;
}

export function renderMainBrainAgentMarkdown(agentName: string = MAIN_BRAIN_DEFAULT_AGENT_NAME): string {
  return `---
name: ${sanitizeAgentName(agentName)}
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
  workspaceDir: string; geminiDir: string; agentMdPath: string; mcpConfigPath: string;
}

function assertCleanMcpFile(file: string): void {
  if (!fs.existsSync(file)) return;
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) throw isoErr("mcp_config not regular file");
  const raw = fs.readFileSync(file, "utf8").trim();
  if (!raw) return;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw isoErr("mcp_config corrupted"); }
  if (!isObj(parsed)) throw isoErr("mcp_config invalid");
  if (parsed.mcpServers !== undefined && (!isObj(parsed.mcpServers) || Object.keys(parsed.mcpServers).length > 0)) {
    throw isoErr("foreign MCP servers");
  }
  if (Object.keys(parsed).some((k) => k !== "mcpServers")) throw isoErr("unexpected mcp_config keys");
}

/** Prepares and verifies the isolated workspace (`kulo-main/agent.md`) and `--gemini-dir` (fail-closed). */
export function ensureMainBrainIsolationDirs(
  stateDir: string, agentName: string = MAIN_BRAIN_DEFAULT_AGENT_NAME, homeDir = os.homedir(),
): MainBrainIsolationDirs {
  const safe = sanitizeAgentName(agentName), base = path.resolve(stateDir);
  const workspaceDir = ensurePrivateDir(path.join(base, "main-brain-workspace"));
  const geminiDir = ensurePrivateDir(path.join(base, "main-brain-gemini"));
  const cG = canon(geminiDir), uG = canon(path.join(homeDir, ".gemini"));
  if (within(cG, uG) || within(uG, cG)) throw isoErr("gemini dir overlaps ~/.gemini");
  const agentMdPath = path.join(ensurePrivateDir(path.join(workspaceDir, ".agents", "agents", safe)), "agent.md");
  const md = renderMainBrainAgentMarkdown(safe);
  if (!fs.existsSync(agentMdPath) || fs.readFileSync(agentMdPath, "utf8") !== md) {
    fs.writeFileSync(agentMdPath, md, { mode: 0o600 });
  }
  const cfgDir = ensurePrivateDir(path.join(geminiDir, "config"));
  const mcpConfigPath = path.join(cfgDir, "mcp_config.json");
  for (const f of [mcpConfigPath, path.join(geminiDir, "mcp_config.json"), path.join(geminiDir, "antigravity", "mcp_config.json")]) {
    assertCleanMcpFile(f);
  }
  for (const d of [path.join(cfgDir, "skills"), path.join(cfgDir, "plugins"), path.join(geminiDir, "skills"), path.join(geminiDir, "plugins")]) {
    if (fs.existsSync(d) && fs.readdirSync(d).some((n) => !n.startsWith("."))) {
      throw isoErr(`foreign entries in ${path.basename(d)}`);
    }
  }
  return { workspaceDir, geminiDir, agentMdPath, mcpConfigPath };
}

export function assertIsolatedMainBrainCommands(
  names: readonly string[],
  opts?: { foreignNames?: ReadonlySet<string>; onUnknownBuiltin?: (names: string[]) => void },
): void {
  const cleaned = names.map((n) => n.trim()).filter(Boolean);
  if (cleaned.length > 20) throw isoErr(`excessive ACP commands (${cleaned.length})`);
  const foreign = cleaned.filter(
    (n) => n.includes(":") || n.includes("/") || (opts?.foreignNames?.has(n) && !MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS.has(n)),
  );
  if (foreign.length) throw isoErr(`foreign ACP commands: ${foreign.slice(0, 8).join(", ")}`);
  const unknown = cleaned.filter((n) => !MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS.has(n));
  if (unknown.length) opts?.onUnknownBuiltin?.(unknown);
}

export const isAllowedMainBrainPermission = (title: string, toolName?: string): boolean =>
  toolName?.trim() ? MAIN_BRAIN_ALLOWED_PERMISSIONS.has(toolName.trim()) : FALLBACK_TITLES.has(title.trim());

export function selectMainBrainPermissionChoice(
  title: string, choices: ReadonlyArray<{ id: string; label: string }>, toolName?: string,
): string {
  const ok = isAllowedMainBrainPermission(title, toolName);
  return choices.find((c) => {
    const t = `${c.id} ${c.label}`.toLowerCase();
    return ok ? t.includes("allow") && !t.includes("reject") && !t.includes("deny") : t.includes("reject") || t.includes("deny");
  })?.id ?? "";
}

export interface MainBrainAcpHostLaunchOptions extends Pick<
  ExternalDriverContext,
  "executable" | "inputsDir" | "overlapsProtected" | "pipe" | "registerCleanup" |
  "event" | "activity" | "contextUsage" | "sessionMode" | "session" | "submitted" | "complete"
> {
  stateDir: string;
  request: Extract<ExternalAgentRequest, { operation: "run" }>;
  toolHandler: (invocation: MainBrainMcpInvocation) => Promise<unknown>;
  redact?: (text: string) => string;
  homeDir?: string;
  availableCommandsTimeoutMs?: number;
}

export async function launchMainBrainAcpTurn(
  o: MainBrainAcpHostLaunchOptions,
): Promise<{ driver: ExternalDriver; mcp: MainBrainMcpServer; dirs: MainBrainIsolationDirs }> {
  const req = o.request, mb = req.mainBrain;
  if (!mb || mb.mode !== "main_brain") throw new Error("Missing mainBrain options");
  if (req.binding.kind !== "antigravity") throw new Error(`Unsupported main-brain client: ${req.binding.kind}`);
  if (!o.executable) throw new Error("Antigravity executable unavailable");

  const agentName = sanitizeAgentName(mb.agentName), home = o.homeDir ?? os.homedir();
  const dirs = ensureMainBrainIsolationDirs(o.stateDir, agentName, home), foreignNames = new Set<string>();
  for (const rel of FOREIGN_DIRS) {
    try {
      const d = path.join(home, ...rel.split("/"));
      if (fs.existsSync(d)) for (const e of fs.readdirSync(d)) if (!e.startsWith(".")) foreignNames.add(e.trim());
    } catch { /* ignore */ }
  }
  const mcp = await startMainBrainMcp({
    runId: req.requestId, taskId: req.taskId, runEpoch: Math.max(1, req.runEpoch), cwd: dirs.workspaceDir,
    conversationId: mb.conversationId, turnToken: mb.turnToken, handler: o.toolHandler, redact: o.redact,
  });

  let isoFail: Error | undefined, active: ExternalDriver | undefined;
  const failIso = (err: Error) => {
    if (!isoFail) { isoFail = err; o.complete("failed", err.message); active?.close(); void mcp.close(); }
  };
  const ctx: ExternalDriverContext = {
    executable: o.executable, inputsDir: o.inputsDir, overlapsProtected: o.overlapsProtected,
    pipe: o.pipe, registerCleanup: o.registerCleanup, event: o.event, activity: o.activity,
    contextUsage: o.contextUsage, sessionMode: o.sessionMode, session: o.session, complete: o.complete,
    binding: req.binding, cwd: dirs.workspaceDir, readOnly: true, noLocalClient: true,
    extraArgs: ["--agent", agentName, "--include-default-customizations=false", "--gemini-dir", dirs.geminiDir],
    systemPromptMetaAppend: mb.systemPromptAppend, prompt: req.prompt, attachments: req.attachments,
    modelId: req.modelId, thinkingLevel: req.thinkingLevel, serviceTier: req.serviceTier, sessionId: req.sessionId,
    runEpoch: req.runEpoch, timeoutMs: req.timeoutMs, servers: [mcp.server],
    submitted: () => { if (isoFail) throw isoFail; o.submitted(); },
    waitForAvailableCommandsMs: req.sessionId ? undefined : (o.availableCommandsTimeoutMs ?? 2000),
    onAvailableCommands: (names) => {
      try {
        assertIsolatedMainBrainCommands(names, {
          foreignNames, onUnknownBuiltin: (u) => o.event("state", `Unknown ACP command(s): ${u.slice(0, 8).join(", ")}`),
        });
      } catch (err) { failIso(err instanceof Error ? err : isoErr("isolation check failed")); }
    },
    permission: async (_id, title, choices, toolName) => {
      if (!isAllowedMainBrainPermission(title, toolName)) o.event("state", `Blocked main-brain permission: ${toolName || title}`);
      return selectMainBrainPermissionChoice(title, choices, toolName);
    },
  };
  try {
    const { driver } = await connectAcp(ctx);
    active = driver;
    if (isoFail) { driver.close(); await mcp.close(); throw isoFail; }
    return { driver, mcp, dirs };
  } catch (err) {
    await mcp.close().catch(() => {});
    throw isoFail ?? err;
  }
}
