import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { ensurePrivateDir, isWithinCanonicalDir as within } from "./platform-fs.js";

/**
 * Toolsets stripped when Hermes runs as Kulo's `isolated_brain` orchestrator.
 * Keeps only Hermes's `web` toolset plus Kulo's ACP session MCP servers (`kulo-brain`).
 */
export const HERMES_ISOLATED_DISABLED_TOOLSETS = [
  "terminal", "file", "code_execution", "delegation", "memory",
  "session_search", "browser", "computer_use", "cronjob", "skills",
  "todo", "connections", "kanban", "tts", "vision", "image_gen", "video", "video_gen",
  "mobile_device", "clarify", "project", "desktop_ui", "catalog", "onboarding",
  "x_search", "discord", "discord_admin", "a2a", "spotify",
] as const;

export const HERMES_ISOLATED_IDLE_EXIT_SECONDS = 15;
const STRIP_TOP_LEVEL_KEYS = new Set([
  "platform_toolsets", "mcp_servers", "gateway", "skills", "memory", "plugins", "cron", "kanban", "hooks",
]);

export function hermesIsolatedHomePath(stateDir: string): string {
  return path.join(path.resolve(stateDir), "main-brain-hermes-isolated");
}

function isTopLevelKeyLine(line: string): string | undefined {
  const m = /^([A-Za-z0-9_-]+)\s*:/u.exec(line);
  return m?.[1];
}

function stripSubkeyBlock(lines: string[], subkey: string): string[] {
  const out: string[] = [];
  let skippingIndent: number | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (skippingIndent !== undefined) {
      if (!trimmed || trimmed.startsWith("#") || indent > skippingIndent) continue;
      skippingIndent = undefined;
    }
    const m = /^(\s*)([A-Za-z0-9_-]+)\s*:/u.exec(line);
    if (m && m[2] === subkey && m[1]!.length > 0) {
      skippingIndent = m[1]!.length;
      continue;
    }
    out.push(line);
  }
  return out;
}

function trimTrailingBlankLines(lines: string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && !out[out.length - 1]!.trim()) out.pop();
  return out;
}

/**
 * Synthesizes an isolated Hermes `config.yaml` preserving LLM/provider/web settings from `sourceYaml`
 * while locking ACP toolsets strictly to `web`, disabling local execution/memory/delegation/browser toolsets,
 * disabling MCP `tool_search` deferral so Kulo control-plane tools stay eagerly visible,
 * clearing user `mcp_servers`, and setting a short unmanaged gateway idle-exit timeout.
 */
export function renderIsolatedHermesConfigYaml(sourceYaml: string): string {
  const rawLines = sourceYaml ? sourceYaml.replace(/\r\n/g, "\n").split("\n") : [];
  const kept: string[] = [];
  let skippingTop = false;
  let activeSection: "agent" | "tools" | undefined;
  const agentLines: string[] = [];
  const toolsLines: string[] = [];
  let sawAgent = false;
  let sawTools = false;

  for (const line of rawLines) {
    const topKey = isTopLevelKeyLine(line);
    if (topKey !== undefined) {
      skippingTop = STRIP_TOP_LEVEL_KEYS.has(topKey);
      if (topKey === "agent") {
        activeSection = "agent";
        sawAgent = true;
        agentLines.push(line);
        continue;
      }
      if (topKey === "tools") {
        activeSection = "tools";
        sawTools = true;
        toolsLines.push(line);
        continue;
      }
      activeSection = undefined;
      if (skippingTop) continue;
      kept.push(line);
      continue;
    }
    if (skippingTop) continue;
    if (activeSection === "agent") {
      agentLines.push(line);
    } else if (activeSection === "tools") {
      toolsLines.push(line);
    } else {
      kept.push(line);
    }
  }

  const disabledBlock = [
    "  disabled_toolsets:",
    ...HERMES_ISOLATED_DISABLED_TOOLSETS.map((ts) => `    - ${ts}`),
  ];

  const finalAgentLines = sawAgent
    ? [...trimTrailingBlankLines(stripSubkeyBlock(agentLines, "disabled_toolsets")), ...disabledBlock]
    : ["agent:", ...disabledBlock];

  let finalToolsLines: string[];
  if (sawTools) {
    const strippedTools = trimTrailingBlankLines(stripSubkeyBlock(toolsLines, "tool_search"));
    if (/^tools\s*:\s*(?:\{\}|null|~)\s*(?:#.*)?$/u.test(strippedTools[0] ?? "")) {
      strippedTools[0] = "tools:";
    }
    const childIndent = strippedTools.slice(1).map((l) => /^(\s+)(?![#\s-])/.exec(l)?.[1]).find(Boolean) ?? "  ";
    finalToolsLines = [
      ...strippedTools,
      `${childIndent}tool_search:`,
      `${childIndent}  enabled: "off"`,
    ];
  } else {
    finalToolsLines = [
      "tools:",
      "  tool_search:",
      '    enabled: "off"',
    ];
  }

  const tail = [
    ...finalAgentLines,
    ...finalToolsLines,
    "platform_toolsets:",
    "  acp:",
    "    - web",
    "mcp_servers: {}",
    "gateway:",
    `  unmanaged_idle_exit_seconds: ${HERMES_ISOLATED_IDLE_EXIT_SECONDS}`,
  ];

  const body = [...trimTrailingBlankLines(kept), ...tail].join("\n").trim();
  return `${body}\n`;
}

function syncPrivateFileCopy(src: string, dst: string): void {
  if (!fs.existsSync(src)) return;
  try {
    const srcStat = fs.statSync(src);
    if (!srcStat.isFile()) return;
    if (fs.existsSync(dst)) {
      const dstStat = fs.lstatSync(dst);
      if (dstStat.isFile() && dstStat.size === srcStat.size && Math.floor(dstStat.mtimeMs) === Math.floor(srcStat.mtimeMs)) {
        return;
      }
      if (dstStat.isSymbolicLink()) fs.unlinkSync(dst);
    }
    const content = fs.readFileSync(src);
    const tmp = `${dst}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try { fs.utimesSync(tmp, srcStat.atime, srcStat.mtime); } catch { /* ignore */ }
    fs.renameSync(tmp, dst);
  } catch { /* non-fatal: provider may use env vars or alternate auth */ }
}

/**
 * Prepares a persistent, isolated `HERMES_HOME` under `stateDir` that mirrors auth/provider routing
 * from the user's source Hermes home without mutating it and without symlinking `gateway.lock` or local state.
 */
export function ensureHermesIsolationConfig(opts: {
  stateDir: string;
  homeDir?: string;
  sourceHermesHome?: string;
}): { hermesHome: string; configPath: string } {
  const home = opts.homeDir ?? os.homedir();
  const hermesHome = ensurePrivateDir(hermesIsolatedHomePath(opts.stateDir));
  const cIso = canon(hermesHome);
  const defaultSource = path.join(home, ".hermes");
  const rawSource = opts.sourceHermesHome?.trim() || process.env.HERMES_HOME?.trim() || defaultSource;
  let sourceHome = path.resolve(rawSource);
  try {
    const cSrc = canon(sourceHome);
    if (within(cIso, cSrc) || within(cSrc, cIso)) sourceHome = path.resolve(defaultSource);
  } catch { /* source may not exist */ }
  const cDefault = canon(defaultSource);
  if (within(cIso, cDefault) || within(cDefault, cIso)) {
    throw Object.assign(new Error("main_brain_isolation_failed: isolated HERMES_HOME overlaps ~/.hermes"), {
      code: "main_brain_isolation_failed",
    });
  }

  const sourceExists = fs.existsSync(sourceHome);
  const sourceConfig = sourceExists && fs.existsSync(path.join(sourceHome, "config.yaml"))
    ? fs.readFileSync(path.join(sourceHome, "config.yaml"), "utf8")
    : "";
  if (sourceExists) {
    syncPrivateFileCopy(path.join(sourceHome, ".env"), path.join(hermesHome, ".env"));
    syncPrivateFileCopy(path.join(sourceHome, "auth.json"), path.join(hermesHome, "auth.json"));
    const srcCreds = path.join(sourceHome, "credentials");
    const dstCreds = path.join(hermesHome, "credentials");
    if (fs.existsSync(srcCreds) && !fs.existsSync(dstCreds)) {
      try { fs.symlinkSync(srcCreds, dstCreds, process.platform === "win32" ? "junction" : "dir"); } catch { /* ignore */ }
    }
  }

  const configPath = path.join(hermesHome, "config.yaml");
  const yaml = renderIsolatedHermesConfigYaml(sourceConfig);
  if (!fs.existsSync(configPath) || fs.readFileSync(configPath, "utf8") !== yaml) {
    fs.writeFileSync(configPath, yaml, { mode: 0o600 });
  }
  return { hermesHome, configPath };
}

interface HermesGatewayPidRecord {
  pid?: unknown;
  kind?: unknown;
  argv?: unknown;
  hermes_home?: unknown;
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function verifyHermesGatewayCommand(pid: number): boolean {
  if (process.platform === "win32") return true;
  try {
    const cmd = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
    }).trim();
    return /hermes|gateway\s+run/i.test(cmd);
  } catch {
    return false;
  }
}

/**
 * Cleanly stops an unmanaged Hermes gateway daemon owned by a Kulo-isolated or ephemeral `HERMES_HOME`
 * so macOS `osascript` launchd wrappers and `--idle-exit` daemons never leak after shutdown/cleanup.
 */
export async function stopOwnedHermesGateway(
  hermesHome: string,
  opts?: { requireIdleExit?: boolean },
): Promise<boolean> {
  const pidPath = path.join(path.resolve(hermesHome), "gateway.pid");
  if (!fs.existsSync(pidPath)) return false;
  let rec: HermesGatewayPidRecord;
  try {
    rec = JSON.parse(fs.readFileSync(pidPath, "utf8")) as HermesGatewayPidRecord;
  } catch {
    return false;
  }
  const pid = typeof rec.pid === "number" ? rec.pid : Number.NaN;
  if (rec.kind !== "hermes-gateway" || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (typeof rec.hermes_home !== "string" || !rec.hermes_home) return false;
  try {
    if (canon(rec.hermes_home) !== canon(hermesHome)) return false;
  } catch {
    if (path.resolve(rec.hermes_home) !== path.resolve(hermesHome)) return false;
  }
  if (opts?.requireIdleExit && !(Array.isArray(rec.argv) && rec.argv.includes("--idle-exit"))) return false;
  if (!isPidAlive(pid) || !verifyHermesGatewayCommand(pid)) return false;

  try { process.kill(pid, "SIGTERM"); } catch { return false; }
  const waitGone = async (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!isPidAlive(pid)) return true;
      await new Promise((r) => setTimeout(r, 40));
    }
    return !isPidAlive(pid);
  };
  if (await waitGone(1_500)) return true;
  try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  await waitGone(500);
  return true;
}

export async function cleanupHermesGatewaysForEnv(
  stateDir: string,
  trackedHomes?: Iterable<string>,
  homeDir = os.homedir(),
): Promise<void> {
  const isoHome = hermesIsolatedHomePath(stateDir);
  await stopOwnedHermesGateway(isoHome, { requireIdleExit: false }).catch(() => {});
  const defaultHome = canon(path.join(homeDir, ".hermes"));
  const seen = new Set<string>([canon(isoHome)]);
  for (const raw of trackedHomes ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let c: string;
    try { c = canon(trimmed); } catch { c = path.resolve(trimmed); }
    if (seen.has(c) || c === defaultHome) continue;
    seen.add(c);
    await stopOwnedHermesGateway(trimmed, { requireIdleExit: true }).catch(() => {});
  }
}
