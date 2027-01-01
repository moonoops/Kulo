import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAIN_BRAIN_TOOL_SURFACE_VERSION, mainBrainPostureForKind, EXTERNAL_CHAT_KINDS, MAIN_BRAIN_SUPPORTED_KINDS as PRIMARY_KINDS,
  type ExecutionTrustMode, type ExternalAgentKind, type ExternalAgentRequest, type MainBrainPosture, type MainBrainRunOptions,
} from "@kulo/protocol";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { ensurePrivateDir, isWithinCanonicalDir as within } from "./platform-fs.js";
import type { ProjectDirectoryRegistry } from "./project-directories.js";
import { beginShadowWriter } from "./shadow-checkpoints.js";
import { knownMcpClient, launchMcpClient, McpDelivery } from "./mcp-delivery.js";
import { checkPrivateAgyHooks, prepareAgyMcpHook } from "./agy-mcp-hook.js";
import { connectClaude } from "./external-agent-claude.js";
import { getAcpFlavor } from "./external-agent-acp.js";
import { connectAcp, connectCodex, connectPi, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { BAD_JSON, CTRL_RE, FORBIDDEN, ignore, isObj, parseJson, sha256 } from "./external-agent-rpc.js";
import {
  MAIN_BRAIN_MCP_SERVER_NAME, startMainBrainMcp,
  type MainBrainMcpInvocation, type MainBrainMcpOptions, type MainBrainMcpServer,
} from "./loopback-mcp-server.js";
import {
  decideMainBrainPermission,
} from "./main-brain-permission-policy.js";
import {
  buildThreePlaneTurnPrompt, mainBrainInstructionTracker, usesOutOfBandStaticSoulChannel,
  type InstructionDeltaTracker, type ThreePlaneTurnPromptOptions,
} from "./main-brain-turn-context.js";
import type { WarmSessionPool } from "./warm-session-pool.js";
import { prepareAgentSkillLaunch, resolveSkillSlugFromDir } from "./skill-projector.js";
import { diagnoseHermesModelFailure, ensureHermesIsolationConfig, syncHermesSoul } from "./hermes-isolation.js";
import { diagnosePiFailure } from "./pi-isolation.js";

export {
  cleanupHermesGatewaysForEnv, diagnoseHermesModelFailure, ensureHermesIsolationConfig, HERMES_ISOLATED_DISABLED_TOOLSETS,
  HERMES_ISOLATED_IDLE_EXIT_SECONDS, hermesIsolatedHomePath, renderIsolatedHermesConfigYaml, stopOwnedHermesGateway,
} from "./hermes-isolation.js";

export {
  decideMainBrainPermission, findMainBrainCommandRedline, isAllowedMainBrainPermission, isMainBrainRedlinePath,
  MAIN_BRAIN_ALLOWED_PERMISSIONS, pickPermissionChoice, selectMainBrainPermissionChoice,
  type MainBrainPermissionDecision, type MainBrainPermissionRequest,
} from "./main-brain-permission-policy.js";
export {
  buildThreePlaneTurnPrompt, FULL_REFRESH_EVERY, InstructionDeltaTracker, isAcpCompactionNotification,
  KULO_PINNED_SECTION_MARKER, mainBrainInstructionTracker, splitInstructionSections, usesOutOfBandStaticSoulChannel,
  type ThreePlaneTurnPromptOptions,
} from "./main-brain-turn-context.js";

export const MAIN_BRAIN_DEFAULT_AGENT_NAME = "kulo-main" as const;
export const MAIN_BRAIN_ISOLATION_ERROR_CODE = "main_brain_isolation_failed" as const;
export const MAIN_BRAIN_SUPPORTED_KINDS: ReadonlySet<ExternalAgentKind> = new Set(PRIMARY_KINDS);
const CHAT_KINDS: ReadonlySet<ExternalAgentKind> = new Set(EXTERNAL_CHAT_KINDS);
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
description: Isolated chat with web search and authorized MCP tools.
mainAgent: true
subagent: false
tools:
  - search_web
---

姓名与角色以本次会话的动态运行上下文为准。无本地硬盘或终端直连权限，只通过 \`search_web\` 与获准的 MCP 工具协作。
`;
}

/** The same member can speak privately and in several shared topics. Keep
 * native state and process pools separate even when they select the same model. */
export function mainBrainStateDir(root: string, kind: ExternalAgentKind, mb: MainBrainRunOptions): string {
  if (mb.memberId === undefined) return root;
  if (!mb.memberId || mb.posture !== "isolated_brain" || !mb.staticPrompt?.trim()) throw isoErr("missing member context");
  const key = sha256(JSON.stringify([kind, mb.memberId, mb.conversationId])).slice(0, 32);
  return ensurePrivateDir(path.join(root, `member-${key}`));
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

/** Prepare the isolated workspace, native agent.md and --gemini-dir for this speaker. */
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
  const agents = ensurePrivateDir(path.join(workspaceDir, ".agents"));
  checkPrivateAgyHooks(workspaceDir);
  const definitions = ensurePrivateDir(path.join(agents, "agents"));
  const agentMdPath = path.join(ensurePrivateDir(path.join(definitions, safe)), "agent.md");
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

type MainBrainWorkspace = Partial<Pick<Extract<ExternalAgentRequest, { operation: "run" }>,
  "cwd" | "projectId" | "directoryId" | "grantRevision" | "workspaceMode" | "readOnly">>;

function mainBrainProjectGrant(req: MainBrainWorkspace, registry?: ProjectDirectoryRegistry) {
  const { projectId, directoryId, grantRevision, cwd } = req;
  if (!registry || !projectId || !directoryId || !grantRevision || !cwd || cwd === "/") {
    throw new Error("Incomplete main-brain directory grant");
  }
  const grant = registry.validate(projectId, cwd, grantRevision);
  if (grant.directoryId !== directoryId || grant.workspaceDir !== canon(cwd)) throw new Error("Working directory grant changed");
  return grant;
}

/** Only an unbound request may use the legacy "/" sentinel for home. */
export function resolveMainBrainWorkspace(
  req: MainBrainWorkspace, posture: MainBrainPosture, registry?: ProjectDirectoryRegistry, home = os.homedir(),
): string | undefined {
  const { projectId, directoryId, grantRevision, cwd } = req;
  if (projectId !== undefined || directoryId !== undefined || grantRevision !== undefined) {
    if (posture !== "federated_os" || req.readOnly || (req.workspaceMode && req.workspaceMode !== "direct")) {
      throw new Error("Main-brain directory access requires a direct federated workspace");
    }
    return mainBrainProjectGrant(req, registry).workspaceDir;
  }
  if (posture !== "federated_os") return undefined;
  if (!cwd || cwd === "/") return home;
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Main-brain working directory unavailable");
  }
  const actual = canon(cwd);
  registry?.assertNoOtherProject(actual);
  return actual;
}

// Called only for admitted runs. The shared external process owner seals after cleanup.
export async function beginMainBrainShadowWriter(
  projects: ProjectDirectoryRegistry, req: Extract<ExternalAgentRequest, { operation: "run" }>, trustMode: ExecutionTrustMode,
) {
  const mb = req.mainBrain;
  if (!mb || trustMode !== "trusted" || !req.projectId || req.readOnly ||
      (req.workspaceMode && req.workspaceMode !== "direct") || resolveMainBrainPosture(req.binding.kind, mb.posture) !== "federated_os") return;
  const grant = mainBrainProjectGrant(req, projects);
  return beginShadowWriter(projects, grant, {
    requestId: req.requestId, workspaceEpoch: req.workspaceEpoch ?? 0, conversationId: mb.conversationId, runEpoch: req.runEpoch,
  });
}

// ACP initialization has no session or MCP mount yet. Keep the prewarmed
// process compatible with the first authorized turn of the same adapter.
export function managedAgyIsolationKey(base: string, version?: string) {
  return knownMcpClient({ kind: "antigravity", version })
    ? sha256(JSON.stringify([base, version, MAIN_BRAIN_TOOL_SURFACE_VERSION])) : base;
}

export function prepareMainBrainAcpLaunchConfig(o: MainBrainWorkspace & {
  stateDir: string;
  kind: ExternalAgentKind;
  agentName?: string;
  posture?: MainBrainPosture;
  projectRegistry?: ProjectDirectoryRegistry;
  skillBundlePaths?: readonly string[];
  homeDir?: string;
  hermesSoulMarkdown?: string;
}): PreparedMainBrainLaunch {
  const { kind, stateDir } = o;
  if (kind === "codex" && o.posture === "federated_os") throw new Error("Codex chat requires isolation");
  if (!CHAT_KINDS.has(kind)) throw new Error(`Unsupported chat client: ${kind}`);
  const posture = resolveMainBrainPosture(kind, o.posture);
  const agentName = sanitizeAgentName(o.agentName);
  const home = o.homeDir ?? os.homedir();
  const federatedCwd = resolveMainBrainWorkspace(o, posture, o.projectRegistry, home);
  for (const bundle of o.skillBundlePaths ?? []) o.projectRegistry?.assertNoOtherProject(bundle, o.projectId, true);
  const skillLaunch = prepareAgentSkillLaunch({ stateDir, kind, posture, workspaceDir: o.cwd, skillBundlePaths: o.skillBundlePaths });
  const { slugs } = collectSkillBundleInfo(o.skillBundlePaths);
  for (const s of skillLaunch.slugs) slugs.add(s);

  let dirs: MainBrainIsolationDirs;
  let cwd: string;
  let extraArgs: string[] | undefined;
  let warmEnv: Record<string, string> | undefined;
  const foreignNames = new Set<string>();

  if (federatedCwd !== undefined) {
    cwd = federatedCwd;
    dirs = { workspaceDir: cwd, geminiDir: "", agentMdPath: "", mcpConfigPath: "" };
    if (kind === "pi") {
      const skillDirs = [...new Set(skillLaunch.nativeSkillDirs)];
      if (skillDirs.length) extraArgs = skillDirs.flatMap((d) => ["--skill", d]);
    }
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
      const hermes = ensureHermesIsolationConfig({
        stateDir, homeDir: home,
        ...(o.hermesSoulMarkdown !== undefined ? { soulMarkdown: o.hermesSoulMarkdown } : {}),
      });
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
  "event" | "activity" | "contextUsage" | "tokenUsage" | "sessionMode" | "session" | "sendingPrompt" | "submitted" | "complete" |
  "controlRoot" | "trustMode" | "blockedEnvNames" | "warmPipeFactory" | "accountRefDir" | "clarification"
> {
  stateDir: string; request: Extract<ExternalAgentRequest, { operation: "run" }>;
  projectRegistry?: ProjectDirectoryRegistry;
  toolHandler: (invocation: MainBrainMcpInvocation) => Promise<unknown>;
  onCorrection?: MainBrainMcpOptions["onCorrection"];
  redact?: (text: string) => string; homeDir?: string; availableCommandsTimeoutMs?: number;
  warmPool?: WarmSessionPool; permission?: ExternalDriverContext["permission"];
  instructionTracker?: InstructionDeltaTracker;
  claudeQueryFn?: Parameters<typeof connectClaude>[2];
}

export async function launchMainBrainAcpTurn(
  o: MainBrainAcpHostLaunchOptions,
): Promise<{ driver: ExternalDriver; mcp: MainBrainMcpServer; dirs: MainBrainIsolationDirs }> {
  const { stateDir: root, request: req, projectRegistry, toolHandler, onCorrection, redact, homeDir, availableCommandsTimeoutMs, warmPool, instructionTracker, claudeQueryFn, ...driverBase } = o;
  const mb = req.mainBrain;
  if (!mb || mb.mode !== "main_brain") throw new Error("Missing mainBrain options");
  const kind = req.binding.kind;
  const stateDir = mainBrainStateDir(root, kind, mb);
  if (kind === "codex" && (!req.modelRequirement || mb.posture === "federated_os")) throw new Error("Codex chat requires a verified isolated model");
  if (!CHAT_KINDS.has(kind)) throw new Error(`Unsupported chat client: ${kind}`);
  if (!o.executable) throw new Error(`${kind === "antigravity" ? "Antigravity" : kind} executable unavailable`);

  const prep = prepareMainBrainAcpLaunchConfig({
    stateDir, kind, agentName: mb.agentName, posture: mb.posture,
    cwd: req.cwd, workspaceMode: req.workspaceMode, readOnly: req.readOnly, projectRegistry,
    projectId: req.projectId, directoryId: req.directoryId, grantRevision: req.grantRevision,
    skillBundlePaths: [...(mb.skillBundlePaths ?? []), ...(req.skillBundlePaths ?? [])],
    homeDir,
  });
  const assertWorkspace = projectRegistry && prep.posture === "federated_os" ? (target?: string) => {
    if (resolveMainBrainWorkspace(req, prep.posture, projectRegistry, homeDir) !== prep.cwd) {
      throw new Error("Main-brain working directory changed");
    }
    if (target !== undefined) {
      projectRegistry.assertNoOtherProject(target, req.projectId);
      if (req.projectId && !within(canon(target), prep.cwd)) throw new Error("Outside authorized working directory");
    }
  } : undefined;

  const enabledTools = mb.enabledMcpTools ?? req.enabledMcpTools;
  const usesThreePlane = mb.staticPrompt !== undefined || mb.reanchorInstructions !== undefined
    || mb.sessionSeed !== undefined || mb.contextDelta !== undefined;
  const hasSkillTool = enabledTools === undefined || enabledTools.includes("kulo_skill");
  const skillIndexLine = prep.allowedSkillSlugs.size > 0
    ? (hasSkillTool
        ? `Available Kulo Skills: ${[...prep.allowedSkillSlugs].sort().join(", ")} (read via kulo_skill)`
        : prep.skillIndexPrompt)
    : prep.skillIndexPrompt;
  const livingSummary = mb.livingSummary?.trim() || req.livingSummary?.trim();
  const staticBody = [mb.staticPrompt?.trim(), skillIndexLine].filter(Boolean).join("\n\n") || undefined;
  const hermesNativeSoul = usesThreePlane && usesOutOfBandStaticSoulChannel(kind, prep.posture) && Boolean(staticBody);
  if (prep.warmEnv?.HERMES_HOME) syncHermesSoul(prep.warmEnv.HERMES_HOME, hermesNativeSoul ? staticBody ?? "" : "");
  const combinedAppend = [
    mb.systemPromptAppend?.trim(),
    livingSummary ? `# Living Summary\n${livingSummary}` : undefined,
    prep.skillIndexPrompt,
  ].filter(Boolean).join("\n\n") || undefined;
  const client = enabledTools?.length === 0 ? undefined : await launchMcpClient(req, o.executable);
  const hook = client === "antigravity" && prep.posture === "isolated_brain" && prep.dirs.geminiDir
    ? prepareAgyMcpHook({ ...prep.dirs, serverName: MAIN_BRAIN_MCP_SERVER_NAME }) : undefined;
  const isolationKey = hook ? managedAgyIsolationKey(prep.warmIsolationKey, req.binding.version) : prep.warmIsolationKey;
  const delivery = client ? new McpDelivery(client, hook) : undefined;
  const mcpOpts: MainBrainMcpOptions = {
    delivery, kuloWebFetchOnly: req.kuloWebFetchOnly,
    runId: req.requestId, taskId: req.taskId, runEpoch: Math.max(1, req.runEpoch), cwd: prep.dirs.workspaceDir,
    conversationId: mb.conversationId, turnToken: mb.turnToken, redact, scopedChat: !!mb.memberId,
    handler: (inv) => { assertWorkspace?.(); return toolHandler(inv); },
    onCorrection: (tool, code) => {
      onCorrection?.(tool, code);
      o.event("state", `MCP input correction tool=${tool} code=${code}`);
    },
    ...(enabledTools ? { enabledTools } : {}),
  };
  const mcp = await startMainBrainMcp(mcpOpts).catch(err => { delivery?.close(); throw err; });

  const st = { isoFail: undefined as Error | undefined, active: undefined as ExternalDriver | undefined };
  const failIso = (err: Error) => {
    if (st.isoFail) return;
    st.isoFail = err;
    o.complete("failed", err.message);
    st.active?.close();
    void mcp.close();
  };
  const { binding, prompt, attachments, modelId, thinkingLevel, serviceTier, sessionId, runEpoch, timeoutMs } = req;
  const reanchor = mb.reanchorInstructions ?? !sessionId;
  const effectivePrompt = usesThreePlane && kind === "claude-code"
    ? buildThreePlaneTurnPrompt({
        nativeSystemDelivered: true, reanchor, kind, posture: prep.posture,
        staticPrompt: staticBody, sessionSeed: mb.sessionSeed, contextDelta: mb.contextDelta, prompt,
      })
    : prompt;
  const threePlaneTurn: ThreePlaneTurnPromptOptions | undefined = usesThreePlane && kind !== "claude-code"
    ? {
        nativeSystemDelivered: kind === "antigravity" || kind === "pi" || hermesNativeSoul,
        reanchor, kind, posture: prep.posture,
        staticPrompt: staticBody, sessionSeed: mb.sessionSeed, contextDelta: mb.contextDelta, prompt,
      }
    : undefined;
  const hermesHome = prep.warmEnv?.HERMES_HOME ?? (process.env.HERMES_HOME?.trim() || path.join(homeDir ?? os.homedir(), ".hermes"));
  const ctx: ExternalDriverContext = {
    ...driverBase,
    managedMcp: mcp,
    contextUsage: (usage, scope) => {
      delivery?.updateContext(usage);
      o.contextUsage?.(usage, scope);
    },
    activity: (label, source) => {
      if (source === "runaway_guard" && label) mcp.queueRunawayReminder(label);
      o.activity?.(label, source);
    },
    complete: (state, error) => {
      if (error === undefined) {
        o.complete(state);
        return;
      }
      if (kind === "hermes" && state !== "completed" && error) {
        const diag = diagnoseHermesModelFailure(error, { hermesHome, modelId });
        if (diag) {
          o.complete(state, diag.message);
          return;
        }
      }
      if (kind === "pi" && state !== "completed" && error) {
        const diag = diagnosePiFailure(error, modelId);
        if (diag) {
          o.complete(state, diag.message);
          return;
        }
      }
      o.complete(state, error);
    },
    binding, modelRequirement: req.modelRequirement,
    cwd: prep.cwd,
    projectId: req.projectId, assertWorkspace,
    readOnly: prep.readOnly,
    noLocalClient: prep.noLocalClient,
    requireHttpMcp: prep.posture === "isolated_brain",
    extraArgs: prep.extraArgs,
    warmEnv: prep.warmEnv,
    warmPosture: prep.posture,
    warmIsolationKey: req.workspaceEpoch
      ? sha256(JSON.stringify([isolationKey, mb.conversationId, req.workspaceEpoch])) : isolationKey,
    // A pooled process outlives its grant, even when the next cwd string matches.
    warmPool: !req.projectId && kind !== "codex" && kind !== "claude-code" && kind !== "pi" && !getAcpFlavor(kind)?.disableWarmPoolWithMcp && warmPool && mb.warmSession !== false ? warmPool : undefined,
    systemPromptMetaAppend: kind === "antigravity"
      ? [usesThreePlane ? staticBody : combinedAppend, mcp.callGuide()].filter(Boolean).join("\n\n") || undefined
      : undefined,
    developerInstructions: kind === "antigravity"
      ? undefined
      : (usesThreePlane ? (hermesNativeSoul ? undefined : staticBody) : (combinedAppend ?? req.developerInstructions?.trim())),
    instructionTracker: kind === "antigravity" || usesThreePlane ? undefined : (instructionTracker ?? mainBrainInstructionTracker),
    ...(threePlaneTurn ? { threePlaneTurn } : {}),
    prompt: effectivePrompt, attachments, modelId, thinkingLevel, serviceTier, sessionId, runEpoch, timeoutMs,
    servers: enabledTools?.length === 0 ? [] : [mcp.server],
    submitted: (confirmedModelId) => {
      if (st.isoFail) throw st.isoFail;
      assertWorkspace?.();
      o.submitted(confirmedModelId);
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
      assertWorkspace?.();
      // Codex command approvals do not authorize access outside the isolated conversation.
      if (kind === "codex") return choices.find((c) => c.label === "decline" || c.id === "deny")?.id ?? "";
      const d = decideMainBrainPermission({
        posture: prep.posture, trustMode: o.trustMode, kind, cwd: prep.cwd,
        title, toolName, toolKind: detail?.toolKind, rawInput: detail?.rawInput, locations: detail?.locations,
        enabledMcpTools: enabledTools, localCorrection: mcp.localCorrection,
        choices, homeDir, isProtected: (p) => {
          try { assertWorkspace?.(p); } catch { return true; }
          return Boolean(o.overlapsProtected?.(p));
        },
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
    assertWorkspace?.();
    const { driver } = kind === "claude-code"
      ? await connectClaude(ctx, false, claudeQueryFn)
      : kind === "codex" ? await connectCodex({
          ...ctx, loopback: enabledTools?.some(name => name === "kulo_dispatch" || name === "kulo_watch")
            ? { server: mcp.server, enabled: enabledTools } : undefined,
        })
        : kind === "pi" ? await connectPi(ctx, false, { stateDir, homeDir })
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
    if (st.isoFail) throw st.isoFail;
    if (kind === "hermes") {
      const diag = diagnoseHermesModelFailure(err, { hermesHome, modelId });
      if (diag) throw diag;
    }
    if (kind === "pi") {
      const diag = diagnosePiFailure(err, modelId);
      if (diag) throw diag;
    }
    throw err;
  }
}
