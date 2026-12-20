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
  "platform_toolsets", "mcp_servers", "gateway", "skills", "memory", "plugins", "cron", "kanban", "hooks", "display",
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

  const cleanedAgentLines = sawAgent
    ? trimTrailingBlankLines(stripSubkeyBlock(stripSubkeyBlock(agentLines, "disabled_toolsets"), "system_prompt"))
    : ["agent:"];
  if (/^agent\s*:\s*(?:\{\}|null|~)\s*(?:#.*)?$/u.test(cleanedAgentLines[0] ?? "")) {
    cleanedAgentLines[0] = "agent:";
  }
  const agentChildIndent = cleanedAgentLines.slice(1).map((l) => /^(\s+)(?![#\s-])/.exec(l)?.[1]).find(Boolean) ?? "  ";
  const disabledBlock = [
    `${agentChildIndent}disabled_toolsets:`,
    ...HERMES_ISOLATED_DISABLED_TOOLSETS.map((ts) => `${agentChildIndent}  - ${ts}`),
  ];

  const finalAgentLines = [...cleanedAgentLines, ...disabledBlock];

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

function syncPrivateFileCopy(src: string, dst: string, opts?: { onlyIfNewer?: boolean }): void {
  if (!fs.existsSync(src)) return;
  try {
    const srcStat = fs.statSync(src);
    if (!srcStat.isFile()) return;
    if (fs.existsSync(dst)) {
      const dstStat = fs.lstatSync(dst);
      if (dstStat.isFile()) {
        const srcMtime = Math.floor(srcStat.mtimeMs);
        const dstMtime = Math.floor(dstStat.mtimeMs);
        if (opts?.onlyIfNewer && dstMtime >= srcMtime) return;
        if (dstStat.size === srcStat.size && dstMtime === srcMtime) return;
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

const stripYamlQuotes = (v: string): string => {
  const t = v.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1).trim() : t;
};

const stripInlineYamlComment = (line: string): string => {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
};

export function parseDisabledHermesPlugins(sourceYaml: string): Set<string> {
  const out = new Set<string>();
  if (!sourceYaml) return out;
  const lines = sourceYaml.replace(/\r\n/g, "\n").split("\n");
  let inPlugins = false;
  let disabledIndent: number | undefined;
  for (const raw of lines) {
    const clean = stripInlineYamlComment(raw);
    const trimmed = clean.trim();
    if (!trimmed) continue;
    const indent = raw.length - raw.trimStart().length;
    const topKey = isTopLevelKeyLine(clean);
    if (topKey !== undefined) {
      inPlugins = topKey === "plugins";
      disabledIndent = undefined;
      continue;
    }
    if (!inPlugins) continue;
    if (disabledIndent !== undefined) {
      if (indent <= disabledIndent) {
        disabledIndent = undefined;
      } else {
        const item = /^-\s*(.+)$/.exec(trimmed);
        if (item?.[1]) {
          const val = stripYamlQuotes(item[1]);
          if (val) out.add(val);
        }
        continue;
      }
    }
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (m && m[1] === "disabled") {
      const rest = (m[2] ?? "").trim();
      if (rest.startsWith("[") && rest.endsWith("]")) {
        for (const part of rest.slice(1, -1).split(",")) {
          const val = stripYamlQuotes(part);
          if (val) out.add(val);
        }
      } else if (!rest) {
        disabledIndent = indent;
      }
    }
  }
  return out;
}

export function readHermesPluginManifest(pluginDir: string): { kind?: string; name?: string } | undefined {
  for (const file of ["plugin.yaml", "plugin.yml"]) {
    const manifestPath = path.join(pluginDir, file);
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const st = fs.lstatSync(manifestPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const lines = fs.readFileSync(manifestPath, "utf8").replace(/\r\n/g, "\n").split("\n");
      let kind: string | undefined;
      let name: string | undefined;
      for (const raw of lines) {
        const clean = stripInlineYamlComment(raw);
        if (!clean.trim() || /^\s/.test(raw)) continue;
        const m = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(clean.trim());
        if (!m) continue;
        if (m[1] === "kind") kind = stripYamlQuotes(m[2]!);
        else if (m[1] === "name") name = stripYamlQuotes(m[2]!);
      }
      return { ...(kind ? { kind } : {}), ...(name ? { name } : {}) };
    } catch { /* non-fatal */ }
  }
  return undefined;
}

const isSafePluginDirName = (name: string) =>
  Boolean(name) && !name.startsWith(".") && !name.startsWith("_") && !name.includes("/") && !name.includes("\\") && name !== "..";

const isValidDirTarget = (absPath: string): boolean => {
  try { return fs.statSync(absPath).isDirectory(); }
  catch { return false; }
};

function syncDirSymlink(src: string, dst: string): void {
  try {
    if (fs.existsSync(dst)) {
      const lst = fs.lstatSync(dst);
      if (!lst.isSymbolicLink()) return;
      try {
        if (canon(fs.realpathSync(dst)) === canon(src)) return;
      } catch { /* broken symlink: replace below */ }
      fs.unlinkSync(dst);
    } else {
      try {
        const lst = fs.lstatSync(dst);
        if (lst.isSymbolicLink()) fs.unlinkSync(dst);
      } catch { /* does not exist */ }
    }
    fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
  } catch { /* non-fatal */ }
}

function pruneStaleSymlinks(dir: string, allowedNames: ReadonlySet<string>): void {
  if (!fs.existsSync(dir)) return;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (allowedNames.has(name)) continue;
      const entryPath = path.join(dir, name);
      try {
        if (fs.lstatSync(entryPath).isSymbolicLink()) fs.unlinkSync(entryPath);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

export function syncHermesModelProviderPlugins(
  sourceHome: string,
  hermesHome: string,
  disabled: ReadonlySet<string>,
): void {
  const dstPlugins = ensurePrivateDir(path.join(hermesHome, "plugins"));
  const allowedFlat = new Set<string>();
  const allowedNested = new Set<string>();
  const srcPlugins = path.join(sourceHome, "plugins");
  const isDisabled = (dirName: string, manifestName?: string) =>
    disabled.has(dirName) || Boolean(manifestName && disabled.has(manifestName)) || disabled.has(`model-providers/${dirName}`);

  if (isValidDirTarget(srcPlugins)) {
    for (const entry of fs.readdirSync(srcPlugins, { withFileTypes: true })) {
      if (!isSafePluginDirName(entry.name) || entry.name === "model-providers") continue;
      const srcDir = path.join(srcPlugins, entry.name);
      if (!isValidDirTarget(srcDir)) continue;
      const manifest = readHermesPluginManifest(srcDir);
      if (manifest?.kind !== "model-provider" || isDisabled(entry.name, manifest.name)) continue;
      allowedFlat.add(entry.name);
      syncDirSymlink(srcDir, path.join(dstPlugins, entry.name));
    }

    const srcModelProviders = path.join(srcPlugins, "model-providers");
    if (isValidDirTarget(srcModelProviders)) {
      const dstModelProviders = ensurePrivateDir(path.join(dstPlugins, "model-providers"));
      for (const entry of fs.readdirSync(srcModelProviders, { withFileTypes: true })) {
        if (!isSafePluginDirName(entry.name)) continue;
        const srcDir = path.join(srcModelProviders, entry.name);
        if (!isValidDirTarget(srcDir)) continue;
        const manifest = readHermesPluginManifest(srcDir);
        if ((manifest?.kind && manifest.kind !== "model-provider") || isDisabled(entry.name, manifest?.name)) continue;
        allowedNested.add(entry.name);
        syncDirSymlink(srcDir, path.join(dstModelProviders, entry.name));
      }
    }
  }

  pruneStaleSymlinks(dstPlugins, allowedFlat);
  const dstModelProviders = path.join(dstPlugins, "model-providers");
  if (fs.existsSync(dstModelProviders)) pruneStaleSymlinks(dstModelProviders, allowedNested);
}

/**
 * Prepares a persistent, isolated `HERMES_HOME` under `stateDir` that mirrors auth/provider routing
 * from the user's source Hermes home without mutating it and without symlinking `gateway.lock` or local state.
 */
export function ensureHermesIsolationConfig(opts: {
  stateDir: string;
  homeDir?: string;
  sourceHermesHome?: string;
  soulMarkdown?: string;
}): { hermesHome: string; configPath: string; soulPath?: string } {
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
    syncPrivateFileCopy(path.join(sourceHome, "auth.json"), path.join(hermesHome, "auth.json"), { onlyIfNewer: true });
    syncPrivateFileCopy(
      path.join(sourceHome, "provider_models_cache.json"),
      path.join(hermesHome, "provider_models_cache.json"),
      { onlyIfNewer: true },
    );
    syncHermesModelProviderPlugins(sourceHome, hermesHome, parseDisabledHermesPlugins(sourceConfig));
    const srcCreds = path.join(sourceHome, "credentials");
    const dstCreds = path.join(hermesHome, "credentials");
    if (isValidDirTarget(srcCreds)) syncDirSymlink(srcCreds, dstCreds);
  }

  const configPath = path.join(hermesHome, "config.yaml");
  const yaml = renderIsolatedHermesConfigYaml(sourceConfig);
  if (!fs.existsSync(configPath) || fs.readFileSync(configPath, "utf8") !== yaml) {
    fs.writeFileSync(configPath, yaml, { mode: 0o600 });
  }
  let soulPath: string | undefined;
  if (opts.soulMarkdown !== undefined) {
    const targetSoul = path.join(hermesHome, "SOUL.md");
    const trimmedSoul = opts.soulMarkdown.trim();
    if (trimmedSoul) {
      const desired = `${trimmedSoul}\n`;
      const lst = fs.existsSync(targetSoul) ? fs.lstatSync(targetSoul) : undefined;
      const cur = lst && !lst.isSymbolicLink() && lst.isFile() ? fs.readFileSync(targetSoul, "utf8") : undefined;
      if (cur !== desired) {
        if (lst?.isSymbolicLink()) fs.unlinkSync(targetSoul);
        const tmp = `${targetSoul}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, desired, { mode: 0o600 });
        fs.renameSync(tmp, targetSoul);
      }
      soulPath = targetSoul;
    } else if (fs.existsSync(targetSoul)) {
      try { fs.unlinkSync(targetSoul); } catch { /* ignore */ }
    }
  }
  return { hermesHome, configPath, ...(soulPath ? { soulPath } : {}) };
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

const HERMES_MODEL_FAILURE_RE = /\b(?:model_resolution_failed|model_not_found|model not found|not advertised)\b/i;

function readPrivateJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveHermesFailureProvider(modelId: string | undefined, authDoc: Record<string, unknown> | undefined): string | undefined {
  const trimmed = modelId?.trim() ?? "";
  if (trimmed && !/^custom:/i.test(trimmed)) {
    const colon = trimmed.indexOf(":");
    if (colon > 0 && colon < trimmed.length - 1) {
      const prefix = trimmed.slice(0, colon).trim().toLowerCase();
      const rest = trimmed.slice(colon + 1).trim();
      if (prefix && rest) return prefix;
    }
  }
  const active = authDoc?.active_provider;
  return typeof active === "string" && active.trim() ? active.trim().toLowerCase() : undefined;
}

function parseResetAtMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const s = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : undefined;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Inspects read-only non-secret status in `hermesHome` when Hermes fails with a model resolution
 * or advertisement error, surfacing expired grants, quota exhaustion, or OAuth refresh failures
 * instead of misreporting them as an unknown model.
 */
export function diagnoseHermesModelFailure(
  error: unknown,
  opts: { hermesHome: string; modelId?: string; nowMs?: number },
): Error | undefined {
  try {
    const msg = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
    if (!msg || !HERMES_MODEL_FAILURE_RE.test(msg)) return undefined;

    const authDoc = readPrivateJsonRecord(path.join(opts.hermesHome, "auth.json"));
    const provider = resolveHermesFailureProvider(opts.modelId, authDoc);
    if (!provider) return undefined;

    const nowMs = opts.nowMs ?? Date.now();
    const nowSec = nowMs / 1000;

    if (provider === "google-ai-ultra") {
      const gDoc = readPrivateJsonRecord(path.join(opts.hermesHome, "credentials", "google_accounts.json"));
      const accounts = gDoc?.accounts;
      if (accounts && typeof accounts === "object" && !Array.isArray(accounts)) {
        const map = accounts as Record<string, unknown>;
        const activeSub = typeof gDoc?.active_sub === "string" && gDoc.active_sub.trim() ? gDoc.active_sub.trim() : undefined;
        const keys = Object.keys(map);
        const rawAcct = activeSub ? map[activeSub] : (keys.length === 1 ? map[keys[0]!] : undefined);
        if (rawAcct && typeof rawAcct === "object" && !Array.isArray(rawAcct)) {
          const rtExp = (rawAcct as Record<string, unknown>).refresh_token_expires_at;
          if (typeof rtExp === "number" && Number.isFinite(rtExp) && rtExp > 0 && rtExp <= Math.floor(nowMs / 1000)) {
            return Object.assign(
              new Error(`auth_required: Hermes provider "${provider}" 7-day sign-in grant expired`),
              { code: "hermes_auth_expired" },
            );
          }
        }
      }
    }

    const poolRoot = authDoc?.credential_pool;
    if (!poolRoot || typeof poolRoot !== "object" || Array.isArray(poolRoot)) return undefined;
    const poolMap = poolRoot as Record<string, unknown>;
    const rawEntries = poolMap[provider] ?? Object.entries(poolMap).find(([k]) => k.trim().toLowerCase() === provider)?.[1];
    if (!Array.isArray(rawEntries)) return undefined;
    const entries = rawEntries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object" && !Array.isArray(e));
    if (!entries.length) return undefined;

    const isDead = (e: Record<string, unknown>) => e.last_status === "dead";
    const isActiveExhausted = (e: Record<string, unknown>) => {
      if (e.last_status !== "exhausted") return false;
      const resetMs = parseResetAtMs(e.last_error_reset_at);
      if (resetMs !== undefined) return resetMs > nowMs;
      return typeof e.last_status_at === "number" && Number.isFinite(e.last_status_at) && (nowSec - e.last_status_at) <= 3600;
    };

    if (entries.every(isDead)) {
      return Object.assign(
        new Error(`auth_required: Hermes provider "${provider}" credentials are marked dead`),
        { code: "hermes_auth_expired" },
      );
    }
    if (!entries.every((e) => isDead(e) || isActiveExhausted(e))) return undefined;

    const hasQuotaError = entries.some(
      (e) =>
        isActiveExhausted(e)
        && (e.last_error_code === 429 || e.last_error_code === 402 || /quota|rate.?limit|billing/i.test(String(e.last_error_reason ?? ""))),
    );
    if (hasQuotaError) {
      return Object.assign(
        new Error(`quota_exhausted: Hermes provider "${provider}" credential pool is rate-limited or quota-exhausted`),
        { code: "hermes_quota_exhausted" },
      );
    }
    return Object.assign(
      new Error(`hermes_credential_refresh_failed: Hermes provider "${provider}" credential refresh failed or timed out`),
      { code: "hermes_credential_refresh_failed" },
    );
  } catch {
    return undefined;
  }
}
