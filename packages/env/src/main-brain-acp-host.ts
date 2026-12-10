import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  mainBrainPostureForKind,
  type ExternalAgentKind, type ExternalAgentRequest, type MainBrainPosture,
} from "@kulo/protocol";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { ensurePrivateDir, isWithinCanonicalDir as within } from "./platform-fs.js";
import { connectClaude } from "./external-agent-claude.js";
import { getAcpFlavor } from "./external-agent-acp.js";
import { connectAcp, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { BAD_JSON, CTRL_RE, FORBIDDEN, ignore, isObj, parseJson, sha256 } from "./external-agent-rpc.js";
import {
  startMainBrainMcp,
  type MainBrainMcpInvocation, type MainBrainMcpOptions, type MainBrainMcpServer,
} from "./loopback-mcp-server.js";
import {
  decideMainBrainPermission, isAllowedMainBrainPermission, MAIN_BRAIN_ALLOWED_PERMISSIONS,
  selectMainBrainPermissionChoice,
} from "./main-brain-permission-policy.js";
import { mainBrainInstructionTracker, type InstructionDeltaTracker } from "./main-brain-turn-context.js";
import type { WarmSessionPool } from "./warm-session-pool.js";
import { prepareAgentSkillLaunch, resolveSkillSlugFromDir } from "./skill-projector.js";
import { ensureHermesIsolationConfig } from "./hermes-isolation.js";

export {
  cleanupHermesGatewaysForEnv, ensureHermesIsolationConfig, HERMES_ISOLATED_DISABLED_TOOLSETS,
  HERMES_ISOLATED_IDLE_EXIT_SECONDS, hermesIsolatedHomePath, renderIsolatedHermesConfigYaml, stopOwnedHermesGateway,
} from "./hermes-isolation.js";

export {
  decideMainBrainPermission, findMainBrainCommandRedline, isAllowedMainBrainPermission, isMainBrainRedlinePath,
  MAIN_BRAIN_ALLOWED_PERMISSIONS, pickPermissionChoice, selectMainBrainPermissionChoice,
  type MainBrainPermissionDecision, type MainBrainPermissionRequest,
} from "./main-brain-permission-policy.js";
export {
  FULL_REFRESH_EVERY, InstructionDeltaTracker, KULO_PINNED_SECTION_MARKER, mainBrainInstructionTracker,
  splitInstructionSections,
} from "./main-brain-turn-context.js";

export const MAIN_BRAIN_DEFAULT_AGENT_NAME = "kulo-main" as const;
export const MAIN_BRAIN_ISOLATION_ERROR_CODE = "main_brain_isolation_failed" as const;
export const MAIN_BRAIN_SUPPORTED_KINDS: ReadonlySet<ExternalAgentKind> = new Set([
  "antigravity", "claude-code", "dsh", "hermes", "openclaw", "opencode", "acp",
]);
export const MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS: ReadonlySet<string> = new Set("plan grill-me learn schedule compact goal automation plugin".split(" "));
const FOREIGN_DIRS = [".gemini/config/skills", ".gemini/config/plugins", ".gemini/skills", ".gemini/plugins", ".gemini/antigravity/skills", ".agents/skills"];
const DSH_DISABLED_PLUGINS = [
  "tool-bash", "tool-fs", "tool-fs-search", "tool-jobs", "tool-skill",
  "tool-agent-team", "tool-working-directory", "subagent",
] as const;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isoErr = (d: string) => Object.assign(new Error(`${MAIN_BRAIN_ISOLATION_ERROR_CODE}: ${d}`), { code: MAIN_BRAIN_ISOLATION_ERROR_CODE });

export function resolveMainBrainPosture(kind: ExternalAgentKind, requested?: MainBrainPosture): MainBrainPosture {
  return requested ?? mainBrainPostureForKind(kind);
}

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
  2. 通过 Kulo MCP 工具协作：长期记忆与历史检索（\`kulo_memory\`）、跨设备与定时任务派单（\`kulo_dispatch\`）、任务状态/推进/停止与权限审批（\`kulo_tasks\`）、飞书直读/Spark 邮件/通知摘要与确认卡回复（\`kulo_messages\`）、原生周期定时（含 Cron）与关注规则（\`kulo_schedule\`）。

# 调度与边界原则
- 闲聊、思考与常识问题直接回复，不要无故调用工具。
- 凡涉及查看本地文件、修改代码、运行命令或操作设备，一律通过 \`kulo_dispatch\` 派单到目标设备与合适智能体，绝不假装自己能直接读写本地文件。
- 项目任务优先指向该项目所在设备；未指明设备的后台任务优先派往常驻节点；涉及“我这台/当前设备”的任务指向发消息设备；关键信息模糊时用一句话礼貌确认，不要瞎猜。
- 不可逆操作前先征得用户同意，绝不在回复中泄露或请求写入敏感凭据明文。
`;
}

export interface MainBrainIsolationDirs { workspaceDir: string; geminiDir: string; agentMdPath: string; mcpConfigPath: string; }

function assertCleanMcpFile(file: string): void {
  if (!fs.existsSync(file)) return;
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) throw isoErr("mcp_config not regular file");
  const raw = fs.readFileSync(file, "utf8").trim();
  if (!raw) return;
  const parsed = parseJson(raw);
  if (parsed === BAD_JSON) throw isoErr("mcp_config corrupted");
  if (!isObj(parsed)) throw isoErr("mcp_config invalid");
  if (parsed.mcpServers !== undefined && (!isObj(parsed.mcpServers) || Object.keys(parsed.mcpServers).length > 0)) throw isoErr("foreign MCP servers");
  if (Object.keys(parsed).some((k) => k !== "mcpServers")) throw isoErr("unexpected mcp_config keys");
}

/** Prepares and verifies the isolated workspace (`kulo-main/agent.md`) and `--gemini-dir` (fail-closed). */
export function ensureMainBrainIsolationDirs(
  stateDir: string, agentName: string = MAIN_BRAIN_DEFAULT_AGENT_NAME, homeDir = os.homedir(),
): MainBrainIsolationDirs {
  const safe = sanitizeAgentName(agentName);
  const base = path.resolve(stateDir);
  const workspaceDir = ensurePrivateDir(path.join(base, "main-brain-workspace"));
  const geminiDir = ensurePrivateDir(path.join(base, "main-brain-gemini"));
  const cG = canon(geminiDir);
  const uG = canon(path.join(homeDir, ".gemini"));
  if (within(cG, uG) || within(uG, cG)) throw isoErr("gemini dir overlaps ~/.gemini");
  const agentMdPath = path.join(ensurePrivateDir(path.join(workspaceDir, ".agents", "agents", safe)), "agent.md");
  const md = renderMainBrainAgentMarkdown(safe);
  if (!fs.existsSync(agentMdPath) || fs.readFileSync(agentMdPath, "utf8") !== md) fs.writeFileSync(agentMdPath, md, { mode: 0o600 });
  const cfgDir = ensurePrivateDir(path.join(geminiDir, "config"));
  const mcpConfigPath = path.join(cfgDir, "mcp_config.json");
  for (const f of [mcpConfigPath, path.join(geminiDir, "mcp_config.json"), path.join(geminiDir, "antigravity", "mcp_config.json")]) assertCleanMcpFile(f);
  for (const d of [path.join(cfgDir, "skills"), path.join(cfgDir, "plugins"), path.join(geminiDir, "skills"), path.join(geminiDir, "plugins")]) {
    if (fs.existsSync(d) && fs.readdirSync(d).some((n) => !n.startsWith("."))) throw isoErr(`foreign entries in ${path.basename(d)}`);
  }
  return { workspaceDir, geminiDir, agentMdPath, mcpConfigPath };
}

export function assertIsolatedMainBrainCommands(
  names: readonly string[],
  opts?: { foreignNames?: ReadonlySet<string>; allowedNames?: ReadonlySet<string>; onUnknownBuiltin?: (names: string[]) => void },
): void {
  const cleaned = names.map((n) => n.trim()).filter(Boolean);
  const maxCmds = 20 + (opts?.allowedNames?.size ?? 0);
  if (cleaned.length > maxCmds) throw isoErr(`excessive ACP commands (${cleaned.length})`);
  const isAllowed = (n: string) => MAIN_BRAIN_ALLOWED_BUILTIN_COMMANDS.has(n) || Boolean(opts?.allowedNames?.has(n));
  const foreign = cleaned.filter((n) => !isAllowed(n) && (n.includes(":") || n.includes("/") || Boolean(opts?.foreignNames?.has(n))));
  if (foreign.length) throw isoErr(`foreign ACP commands: ${foreign.slice(0, 8).join(", ")}`);
  const unknown = cleaned.filter((n) => !isAllowed(n));
  if (unknown.length) opts?.onUnknownBuiltin?.(unknown);
}

function isValidSkillBundlePath(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw || CTRL_RE.test(raw) || !path.isAbsolute(raw)) return false;
  if (raw.split(/[\\/]/).includes("..")) return false;
  if (!fs.existsSync(raw)) return true;
  try {
    const lst = fs.lstatSync(raw);
    return !lst.isSymbolicLink() && fs.statSync(raw).isDirectory();
  } catch {
    return false;
  }
}

function collectSkillBundleInfo(rawPaths?: readonly string[]): { validDirs: string[]; slugs: Set<string> } {
  const validDirs: string[] = [];
  const slugs = new Set<string>();
  const seen = new Set<string>();
  const addDirsFrom = (dir: string) => {
    if (!fs.existsSync(dir)) return false;
    let found = false;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.name.startsWith(".") && ent.isDirectory() && SLUG_RE.test(ent.name)) {
        slugs.add(ent.name);
        found = true;
      }
    }
    return found;
  };
  for (const raw of rawPaths ?? []) {
    if (!isValidSkillBundlePath(raw)) continue;
    const norm = path.resolve(raw);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const exists = fs.existsSync(norm);
    if (exists) validDirs.push(norm);
    let foundNested = false;
    if (exists) {
      if (addDirsFrom(path.join(norm, ".agents", "skills"))) foundNested = true;
      if (addDirsFrom(path.join(norm, "skills"))) foundNested = true;
      if (!foundNested && !fs.existsSync(path.join(norm, "SKILL.md"))) {
        const base = path.basename(norm);
        if (base === "skills" || base === ".agents") foundNested = addDirsFrom(norm);
      }
    }
    if (!foundNested) {
      const slug = resolveSkillSlugFromDir(norm);
      if (slug && SLUG_RE.test(slug)) slugs.add(slug);
    }
  }
  return { validDirs, slugs };
}

export function ensureDshIsolationConfig(
  stateDir: string, skillDirs: readonly string[],
): { dshHome: string; patchPath: string } {
  const dshHome = ensurePrivateDir(path.join(path.resolve(stateDir), "main-brain-dsh"));
  const patchPath = path.join(dshHome, "no-local.yml");
  const dshSkillDirs = skillDirs.map((d) => {
    const nested = path.join(d, ".agents", "skills");
    return fs.existsSync(nested) ? nested : d;
  });
  const lines = [
    ...DSH_DISABLED_PLUGINS.flatMap((id) => [`- id: ${id}`, "  disabled: true"]),
    ...(process.platform === "win32" ? ["- id: tool-pwsh", "  disabled: true"] : []),
    ...(dshSkillDirs.length
      ? [
          "- id: skill-filesystem",
          "  disabled: false",
          "  config:",
          "    includeDefaultRoots: false",
          "    watch: false",
          "    customSkillDirs:",
          ...dshSkillDirs.map((d) => `      - ${JSON.stringify(d)}`),
        ]
      : ["- id: skill-filesystem", "  disabled: true"]),
  ];
  const yaml = `${lines.join("\n")}\n`;
  if (!fs.existsSync(patchPath) || fs.readFileSync(patchPath, "utf8") !== yaml) {
    fs.writeFileSync(patchPath, yaml, { mode: 0o600 });
  }
  return { dshHome, patchPath };
}

export interface PreparedMainBrainLaunch {
  kind: ExternalAgentKind;
  posture: MainBrainPosture;
  agentName: string;
  dirs: MainBrainIsolationDirs;
  cwd: string;
  noLocalClient: boolean;
  readOnly: boolean;
  extraArgs?: string[];
  warmEnv?: Record<string, string>;
  warmIsolationKey: string;
  foreignNames: Set<string>;
  allowedSkillSlugs: Set<string>;
  skillIndexPrompt?: string;
}

export function prepareMainBrainAcpLaunchConfig(o: {
  stateDir: string;
  kind: ExternalAgentKind;
  agentName?: string;
  posture?: MainBrainPosture;
  cwd?: string;
  workspaceMode?: ExternalAgentRequest["operation"] extends never ? never : string;
  skillBundlePaths?: readonly string[];
  homeDir?: string;
}): PreparedMainBrainLaunch {
  const { kind, stateDir } = o;
  if (!MAIN_BRAIN_SUPPORTED_KINDS.has(kind)) throw new Error(`Unsupported main-brain client: ${kind}`);
  const posture = resolveMainBrainPosture(kind, o.posture);
  const agentName = sanitizeAgentName(o.agentName);
  const home = o.homeDir ?? os.homedir();
  const skillLaunch = prepareAgentSkillLaunch({ stateDir, kind, posture, workspaceDir: o.cwd, skillBundlePaths: o.skillBundlePaths });
  const { slugs } = collectSkillBundleInfo(o.skillBundlePaths);
  for (const s of skillLaunch.slugs) slugs.add(s);

  let dirs: MainBrainIsolationDirs;
  let cwd: string;
  let extraArgs: string[] | undefined;
  let warmEnv: Record<string, string> | undefined;
  const foreignNames = new Set<string>();

  if (posture === "federated_os") {
    cwd = o.cwd && o.cwd !== "/" && fs.existsSync(o.cwd) ? o.cwd : home;
    dirs = { workspaceDir: cwd, geminiDir: "", agentMdPath: "", mcpConfigPath: "" };
  } else if (kind === "antigravity") {
    dirs = ensureMainBrainIsolationDirs(stateDir, agentName, home);
    cwd = dirs.workspaceDir;
    const addDirs = [...new Set(skillLaunch.agyAddDirs)];
    extraArgs = [
      "--agent", agentName, "--include-default-customizations=false", "--gemini-dir", dirs.geminiDir,
      ...addDirs.flatMap((d) => ["--add-dir", d]),
    ];
    for (const rel of FOREIGN_DIRS) {
      ignore(() => {
        const d = path.join(home, ...rel.split("/"));
        if (fs.existsSync(d)) for (const e of fs.readdirSync(d)) if (!e.startsWith(".")) foreignNames.add(e.trim());
      });
    }
  } else {
    const workspaceDir = ensurePrivateDir(path.join(path.resolve(stateDir), "main-brain-workspace"));
    dirs = { workspaceDir, geminiDir: "", agentMdPath: "", mcpConfigPath: "" };
    cwd = workspaceDir;
    if (kind === "dsh") {
      const dsh = ensureDshIsolationConfig(stateDir, skillLaunch.nativeSkillDirs);
      extraArgs = ["--patch", dsh.patchPath];
      warmEnv = { DSH_HOME: dsh.dshHome };
    } else if (kind === "opencode") {
      extraArgs = ["--pure"];
    } else if (kind === "hermes") {
      const hermes = ensureHermesIsolationConfig({ stateDir, homeDir: home });
      warmEnv = { HERMES_HOME: hermes.hermesHome };
    } else if (kind === "claude-code") {
      const pluginDirs = [...new Set(skillLaunch.claudePluginDirs)];
      if (pluginDirs.length) extraArgs = pluginDirs.flatMap((d) => ["--plugin-dir", d]);
    }
  }

  const noLocalClient = posture !== "federated_os";
  const readOnly = posture === "isolated_brain" || o.workspaceMode === "read_only";
  const warmIsolationKey = sha256(JSON.stringify({
    kind, posture, agentName, cwd, noLocalClient, readOnly,
    extraArgs: extraArgs ?? [], warmEnv: warmEnv ?? {},
  }));

  return {
    kind, posture, agentName, dirs, cwd, noLocalClient, readOnly,
    extraArgs, warmEnv, warmIsolationKey, foreignNames, allowedSkillSlugs: slugs,
    ...(skillLaunch.indexPrompt ? { skillIndexPrompt: skillLaunch.indexPrompt } : {}),
  };
}

export interface MainBrainAcpHostLaunchOptions extends Pick<
  ExternalDriverContext,
  "executable" | "inputsDir" | "overlapsProtected" | "pipe" | "registerCleanup" |
  "event" | "activity" | "contextUsage" | "sessionMode" | "session" | "submitted" | "complete" |
  "controlRoot" | "trustMode" | "blockedEnvNames" | "warmPipeFactory"
> {
  stateDir: string; request: Extract<ExternalAgentRequest, { operation: "run" }>;
  toolHandler: (invocation: MainBrainMcpInvocation) => Promise<unknown>;
  redact?: (text: string) => string; homeDir?: string; availableCommandsTimeoutMs?: number;
  warmPool?: WarmSessionPool; permission?: ExternalDriverContext["permission"];
  instructionTracker?: InstructionDeltaTracker;
  claudeQueryFn?: Parameters<typeof connectClaude>[2];
}

export async function launchMainBrainAcpTurn(
  o: MainBrainAcpHostLaunchOptions,
): Promise<{ driver: ExternalDriver; mcp: MainBrainMcpServer; dirs: MainBrainIsolationDirs }> {
  const { stateDir, request: req, toolHandler, redact, homeDir, availableCommandsTimeoutMs, warmPool, instructionTracker, claudeQueryFn, ...driverBase } = o;
  const mb = req.mainBrain;
  if (!mb || mb.mode !== "main_brain") throw new Error("Missing mainBrain options");
  const kind = req.binding.kind;
  if (!MAIN_BRAIN_SUPPORTED_KINDS.has(kind)) throw new Error(`Unsupported main-brain client: ${kind}`);
  if (!o.executable) throw new Error(`${kind === "antigravity" ? "Antigravity" : kind} executable unavailable`);

  const prep = prepareMainBrainAcpLaunchConfig({
    stateDir, kind, agentName: mb.agentName, posture: mb.posture,
    cwd: req.cwd, workspaceMode: req.workspaceMode,
    skillBundlePaths: [...(mb.skillBundlePaths ?? []), ...(req.skillBundlePaths ?? [])],
    homeDir,
  });

  const livingSummary = mb.livingSummary?.trim() || req.livingSummary?.trim();
  const combinedAppend = [
    mb.systemPromptAppend?.trim(),
    livingSummary ? `# Living Summary\n${livingSummary}` : undefined,
    prep.skillIndexPrompt,
  ].filter(Boolean).join("\n\n") || undefined;
  const enabledTools = mb.enabledMcpTools ?? req.enabledMcpTools;
  const mcpOpts: MainBrainMcpOptions = {
    runId: req.requestId, taskId: req.taskId, runEpoch: Math.max(1, req.runEpoch), cwd: prep.dirs.workspaceDir,
    conversationId: mb.conversationId, turnToken: mb.turnToken, handler: toolHandler, redact,
    ...(enabledTools ? { enabledTools } : {}),
  };
  const mcp = await startMainBrainMcp(mcpOpts);

  const st = { isoFail: undefined as Error | undefined, active: undefined as ExternalDriver | undefined };
  const failIso = (err: Error) => {
    if (st.isoFail) return;
    st.isoFail = err;
    o.complete("failed", err.message);
    st.active?.close();
    void mcp.close();
  };
  const { binding, prompt, attachments, modelId, thinkingLevel, serviceTier, sessionId, runEpoch, timeoutMs } = req;
  const ctx: ExternalDriverContext = {
    ...driverBase,
    binding,
    cwd: prep.cwd,
    readOnly: prep.readOnly,
    noLocalClient: prep.noLocalClient,
    requireHttpMcp: prep.posture === "isolated_brain",
    extraArgs: prep.extraArgs,
    warmEnv: prep.warmEnv,
    warmPosture: prep.posture,
    warmIsolationKey: prep.warmIsolationKey,
    warmPool: kind !== "claude-code" && !getAcpFlavor(kind)?.disableWarmPoolWithMcp && warmPool && mb.warmSession !== false ? warmPool : undefined,
    systemPromptMetaAppend: kind === "antigravity" ? combinedAppend : undefined,
    developerInstructions: kind === "antigravity" ? undefined : (combinedAppend ?? req.developerInstructions?.trim()),
    instructionTracker: kind === "antigravity" ? undefined : (instructionTracker ?? mainBrainInstructionTracker),
    prompt, attachments, modelId, thinkingLevel, serviceTier, sessionId, runEpoch, timeoutMs,
    servers: [mcp.server],
    submitted: () => {
      if (st.isoFail) throw st.isoFail;
      o.submitted();
    },
    waitForAvailableCommandsMs: kind === "antigravity" && prep.posture === "isolated_brain" && !sessionId
      ? (availableCommandsTimeoutMs ?? 2000)
      : undefined,
    onAvailableCommands: kind === "antigravity" && prep.posture === "isolated_brain"
      ? (names) => {
          try {
            assertIsolatedMainBrainCommands(names, {
              foreignNames: prep.foreignNames,
              allowedNames: prep.allowedSkillSlugs,
              onUnknownBuiltin: (u) => o.event("state", `Unknown ACP command(s): ${u.slice(0, 8).join(", ")}`),
            });
          } catch (err) {
            failIso(err instanceof Error ? err : isoErr("isolation check failed"));
          }
        }
      : undefined,
    permission: async (id, title, choices, toolName, detail) => {
      const d = decideMainBrainPermission({
        posture: prep.posture, trustMode: o.trustMode, kind, cwd: prep.cwd,
        title, toolName, toolKind: detail?.toolKind, rawInput: detail?.rawInput, locations: detail?.locations,
        choices, homeDir, isProtected: o.overlapsProtected,
      });
      if (d.allow) {
        if (d.category !== "kulo_tool") {
          o.event("state", `Auto-allowed main-brain ${d.category}: ${toolName || title} (${d.reason})`);
        }
        return d.choiceId;
      }
      o.event("state", `Blocked main-brain permission (${d.category}): ${toolName || title} — ${d.reason}`);
      if (prep.posture === "federated_os" && !d.hardRedline && o.permission) {
        return o.permission(id, title, choices, toolName, detail);
      }
      return d.choiceId;
    },
  };
  try {
    const { driver } = kind === "claude-code"
      ? await connectClaude(ctx, false, claudeQueryFn)
      : await connectAcp(ctx);
    st.active = driver;
    if (st.isoFail) {
      driver.close();
      await mcp.close();
      throw st.isoFail;
    }
    return { driver, mcp, dirs: prep.dirs };
  } catch (err) {
    await mcp.close().catch(() => {});
    throw st.isoFail ?? err;
  }
}
