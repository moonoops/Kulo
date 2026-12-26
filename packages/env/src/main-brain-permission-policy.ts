import os from "node:os";
import path from "node:path";
import {
  MAIN_BRAIN_MCP_TOOL_NAMES,
  type ExecutionTrustMode, type ExternalAgentKind, type MainBrainPosture,
} from "@kulo/protocol";
import { isProtectedAcpPath, resolveAcpPath } from "./external-agent-drivers.js";
import { MAIN_BRAIN_MCP_SERVER_NAME, mainBrainReadInputHint, normalizeMainBrainMemoryArgs, validateMainBrainToolArguments } from "./loopback-mcp-server.js";
import { isWithinCanonicalDir as within } from "./platform-fs.js";

/**
 * Deterministic permission policy for external ACP main brains.
 *
 * A main brain turn has no human watching a permission prompt, so every `session/request_permission`
 * must be answered immediately: parking it (as worker runs do) deadlocks the turn until the agent's own
 * approval timeout. Kulo MCP tools are always allowed; `federated_os` native tools follow the execution
 * trust mode; catastrophic commands and credential/persistence paths are always rejected so the brain
 * has to route them through `kulo_dispatch`, where worker permissions reach Kulo's approval cards.
 */

const MAIN_BRAIN_MCP_SERVER_UNDERSCORE = MAIN_BRAIN_MCP_SERVER_NAME.replace(/-/g, "_");
export const MAIN_BRAIN_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "search_web", "web_search",
  ...MAIN_BRAIN_MCP_TOOL_NAMES.flatMap((t) => [
    `mcp_${MAIN_BRAIN_MCP_SERVER_NAME}_${t}`,
    `mcp__${MAIN_BRAIN_MCP_SERVER_NAME}__${t}`,
    `mcp_${MAIN_BRAIN_MCP_SERVER_UNDERSCORE}_${t}`,
    `mcp__${MAIN_BRAIN_MCP_SERVER_UNDERSCORE}__${t}`,
  ]),
]);
const FALLBACK_TITLES: ReadonlySet<string> = new Set([
  ...MAIN_BRAIN_ALLOWED_PERMISSIONS,
  ...MAIN_BRAIN_MCP_TOOL_NAMES.flatMap((t) => [
    `Run mcp_${MAIN_BRAIN_MCP_SERVER_NAME}_${t}`,
    `Run mcp__${MAIN_BRAIN_MCP_SERVER_NAME}__${t}`,
    `Run mcp_${MAIN_BRAIN_MCP_SERVER_UNDERSCORE}_${t}`,
    `Run mcp__${MAIN_BRAIN_MCP_SERVER_UNDERSCORE}__${t}`,
  ]),
]);

export const isAllowedMainBrainPermission = (title: string, toolName?: string): boolean =>
  toolName?.trim() ? MAIN_BRAIN_ALLOWED_PERMISSIONS.has(toolName.trim()) : FALLBACK_TITLES.has(title.trim());

export interface PermissionChoice { id: string; label: string; kind?: string }

/** Picks a single-use allow (never "always"/"session") or a reject option; "" when none exists. */
export function pickPermissionChoice(choices: ReadonlyArray<PermissionChoice>, allow: boolean): string {
  const text = (c: PermissionChoice) => `${c.id} ${c.label}`.toLowerCase();
  const isReject = (c: PermissionChoice) => /reject|deny|cancel/.test(`${c.kind ?? ""} ${text(c)}`);
  if (allow) {
    const allows = choices.filter((c) => !isReject(c) && /allow/.test(`${c.kind ?? ""} ${text(c)}`));
    const once = allows.find((c) => c.kind === "allow_once")
      ?? allows.find((c) => !/always|session|permanent/.test(`${c.kind ?? ""} ${text(c)}`));
    return (once ?? allows[0])?.id ?? "";
  }
  const rejects = choices.filter(isReject);
  return (rejects.find((c) => c.kind === "reject_once") ?? rejects.find((c) => !/always/.test(text(c))) ?? rejects[0])?.id ?? "";
}

export function selectMainBrainPermissionChoice(title: string, choices: ReadonlyArray<PermissionChoice>, toolName?: string): string {
  return pickPermissionChoice(choices, isAllowedMainBrainPermission(title, toolName));
}

// --- Command redlines (always rejected for a main brain, regardless of trust mode) ---

const ROOTISH_TARGET = /^(?:\/+\*?|~\/?\*?|\$\{?HOME\}?\/?\*?|\/(?:Users|home|etc|usr|var|bin|sbin|lib|lib64|opt|System|Library|Applications|private|boot|dev|proc|root|srv|mnt|Volumes)\/?\*?)$/;
const HEAD_REDLINES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(["mkfs", "wipefs", "fdisk", "sfdisk", "parted", "gdisk"].map((c) => [c, "disk or partition formatting"])),
  ...Object.fromEntries(["shutdown", "reboot", "halt", "poweroff"].map((c) => [c, "system shutdown or reboot"])),
  ...Object.fromEntries(["sudo", "doas", "pkexec", "su"].map((c) => [c, "privilege escalation"])),
};
const COMMAND_REDLINES: ReadonlyArray<readonly [label: string, re: RegExp]> = [
  ["disk or partition formatting", /\bdiskutil\s+(?:erase\w*|zerodisk|secureerase|partitiondisk|reformat|apfs\s+delete\w*)\b/i],
  ["raw device write", /\bdd\b[^;&|]*\bof=\/dev\/|>\s*\/dev\/(?:sd|hd|nvme|disk|rdisk|mmcblk)/i],
  ["fork bomb", /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/],
  ["system shutdown or reboot", /(?:^|[;&|]\s*)init\s+[06]\b|\bsystemctl\s+(?:poweroff|reboot|halt|kexec)\b/i],
  ["piping remote content into an interpreter", /\b(?:curl|wget)\b[^;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b|\b(?:curl|wget)\b[^;&]*\|\s*(?:sudo\s+)?(?:python3?|perl|ruby|node)\b|\b(?:ba|z)?sh\s+(?:-c\s+)?["']?(?:<\(|\$\()\s*(?:curl|wget)\b/i],
  ["force-pushing git history", /\bgit\s+push\b[^;&|]*(?:\s--force(?:-with-lease)?\b|\s-f\b|\s--mirror\b|\s\+[\w./-]+)/i],
  ["keychain or credential dump", /\bsecurity\s+(?:dump-keychain|export|find-(?:generic|internet)-password\b[^;&|]*\s-[a-zA-Z]*w)/i],
  ["killing every process", /\bkill\s+-(?:9|KILL|SIGKILL)\s+-1\b|\bpkill\s+-9\s+-u\b/i],
  ["overwriting system configuration", /(?:^|[^>])>>?\s*\/etc\/|\btee\s+(?:-a\s+)?\/etc\//i],
  ["erasing scheduled jobs", /\bcrontab\s+-r\b/i],
  ["bulk delete from a root or home directory", /\bfind\s+(?:\/|~|\$\{?HOME\}?)\/?\s[^;&|]*-(?:delete|exec\s+rm)\b/i],
];

const shellTokens = (segment: string) => segment.trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, "")).filter(Boolean);

const WRAPPERS = new Set(["command", "env", "nice", "nohup", "time", "exec", "xargs"]);

function segmentRedline(segment: string): string | undefined {
  const toks = shellTokens(segment.replace(/^[\s({]+/, ""));
  while (toks.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0]!) || WRAPPERS.has(toks[0]!))) toks.shift();
  const head = path.basename(toks[0] ?? "").replace(/\.\w+$/, "");
  const headHit = HEAD_REDLINES[head];
  if (headHit) return headHit;
  const cmd = path.basename(toks[0] ?? "");
  const args = toks.slice(1);
  const flags = args.filter((a) => a.startsWith("-"));
  const targets = args.filter((a) => !a.startsWith("-"));
  const recursive = flags.some((f) => f === "--recursive" || (/^-[A-Za-z]+$/.test(f) && /[rR]/.test(f)));
  if (cmd === "rm" && (flags.includes("--no-preserve-root") || (recursive && targets.some((t) => ROOTISH_TARGET.test(t))))) {
    return "recursive delete of a root or home directory";
  }
  if ((cmd === "chmod" || cmd === "chown" || cmd === "chgrp") && recursive && targets.slice(1).some((t) => ROOTISH_TARGET.test(t))) {
    return "recursive permission change on a root or home directory";
  }
  return undefined;
}

const SHELL_C_RE = /(?:^|[;&|]\s*)(?:(?:\/[\w./-]+)?(?:ba|z|da|k)?sh)\s+-[a-zA-Z]*c[a-zA-Z]*\s+(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|(\S+))/g;

/** Returns a short label when a shell command hits a Kulo main-brain redline. */
export function findMainBrainCommandRedline(command: string, depth = 0): string | undefined {
  const normalized = command.replace(/\\\r?\n/g, " ").trim();
  if (!normalized) return undefined;
  if (depth < 2) {
    for (const m of normalized.matchAll(SHELL_C_RE)) {
      const inner = (m[1]?.replace(/\\(["\\$`])/g, "$1") ?? m[2] ?? m[3] ?? "").trim();
      if (inner) {
        const nested = findMainBrainCommandRedline(inner, depth + 1);
        if (nested) return nested;
      }
    }
  }
  for (const segment of normalized.split(/&&|\|\||[;\n|]/)) {
    const hit = segmentRedline(segment);
    if (hit) return hit;
  }
  return COMMAND_REDLINES.find(([, re]) => re.test(normalized))?.[0];
}

// --- Edit redlines: credential stores and persistence hooks (always rejected) ---

const HOME_REDLINE_RELS = [
  ".ssh", ".aws", ".gnupg", ".kube", ".docker/config.json", ".netrc", ".npmrc", ".pypirc", ".git-credentials",
  ".config/gh", ".config/gcloud", ".azure", "Library/Keychains", "Library/LaunchAgents",
  ".zshrc", ".zprofile", ".zshenv", ".bashrc", ".bash_profile", ".profile", ".config/fish/config.fish",
];
const SYSTEM_REDLINE_DIRS = ["/etc", "/private/etc", "/Library/LaunchDaemons", "/Library/LaunchAgents", "/System", "/usr", "/bin", "/sbin", "/boot"];

export function isMainBrainRedlinePath(abs: string, homeDir = os.homedir()): boolean {
  const norm = path.resolve(abs);
  const insideOrEq = (root: string) => norm === root || norm.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
  const homes = [...new Set([homeDir, safeResolve(homeDir)])];
  if (homes.some((h) => HOME_REDLINE_RELS.some((rel) => insideOrEq(path.join(h, ...rel.split("/")))))) return true;
  return SYSTEM_REDLINE_DIRS.some(insideOrEq);
}

function safeResolve(p: string): string {
  try { return resolveAcpPath(p); } catch { return path.resolve(p); }
}

// --- Decision ---

export type MainBrainPermissionCategory = "kulo_tool" | "command" | "edit" | "read" | "other";
export interface MainBrainPermissionRequest {
  posture: MainBrainPosture; trustMode?: ExecutionTrustMode; kind: ExternalAgentKind; cwd: string;
  enabledMcpTools?: readonly string[];
  title: string; toolName?: string; toolKind?: string; rawInput?: unknown; locations?: readonly string[];
  choices: ReadonlyArray<PermissionChoice>; homeDir?: string; isProtected?: (p: string) => boolean;
}
export interface MainBrainPermissionDecision {
  allow: boolean; choiceId: string; category: MainBrainPermissionCategory; reason: string; hardRedline: boolean;
}

const READ_KINDS = new Set(["read", "search", "fetch", "think"]);
const EDIT_KINDS = new Set(["edit", "delete", "move"]);
const EDIT_TOOLS = new Set(["write_file", "patch", "edit", "write", "edit_file", "str_replace", "multi_edit", "apply_patch", "delete_file", "move_file"]);
const V4A_PATH_RE = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");

function extractPatchPaths(patchText: string): string[] {
  const out: string[] = [];
  if (!patchText) return out;
  for (const m of patchText.matchAll(V4A_PATH_RE)) {
    const p = m[1]?.trim();
    if (p) out.push(p);
  }
  return out;
}

function classify(r: MainBrainPermissionRequest): { category: Exclude<MainBrainPermissionCategory, "kulo_tool">; command?: string; paths: string[] } {
  const raw = obj(r.rawInput), args = obj(raw.arguments ?? raw.args ?? raw.input);
  const kind = r.toolKind?.trim().toLowerCase() ?? "";
  const tool = (str(raw.tool) || str(raw.name) || r.toolName || "").trim().toLowerCase();
  const command = str(raw.command) || str(args.command) || str(raw.cmd);
  const paths = [...new Set([
    ...(r.locations ?? []),
    ...[raw.path, raw.file_path, raw.filePath, args.path, args.file_path, args.filePath, args.target, raw.destination, args.destination]
      .map(str),
    ...extractPatchPaths(str(args.patch) || str(raw.patch)),
  ].map((p) => p.trim()).filter(Boolean))].slice(0, 32);
  if (kind === "execute" || (!kind && command)) return { category: "command", command: command || r.title, paths };
  if (EDIT_KINDS.has(kind) || EDIT_TOOLS.has(tool)) return { category: "edit", paths };
  if (READ_KINDS.has(kind)) return { category: "read", paths };
  return { category: "other", paths };
}

/** Resolves a main-brain permission request immediately; never returns a pending/unknown outcome. */
export function decideMainBrainPermission(r: MainBrainPermissionRequest): MainBrainPermissionDecision {
  const decide = (allow: boolean, category: MainBrainPermissionCategory, reason: string, hardRedline = false): MainBrainPermissionDecision =>
    ({ allow, category, reason, hardRedline, choiceId: pickPermissionChoice(r.choices, allow) });
  // agy 1.6 wraps MCP calls as "execute". Never let this wrapper fall through to native command approvals.
  if (r.kind === "antigravity" && r.toolName === "call_mcp_tool") {
    const raw = obj(r.rawInput), name = str(raw.ToolName);
    const args = normalizeMainBrainMemoryArgs(name, raw.Arguments);
    const once = r.choices.filter(c => c.kind === "allow_once");
    const id = pickPermissionChoice(once, true);
    if (r.toolKind !== "execute" || r.locations?.length || r.title !== `MCP Tool ${name}` ||
        raw.ServerName !== MAIN_BRAIN_MCP_SERVER_NAME || Object.keys(raw).length !== 3 ||
        (!validateMainBrainToolArguments(name, args) && !mainBrainReadInputHint(name, args)) ||
        (r.enabledMcpTools !== undefined && !r.enabledMcpTools.includes(name)) ||
        !id || r.choices.filter(c => c.id === id).length !== 1) {
      return decide(false, "other", "unverified MCP request or no single-use grant", true);
    }
    return { allow: true, category: "kulo_tool", reason: "Kulo MCP tool", hardRedline: false, choiceId: id };
  }
  if (isAllowedMainBrainPermission(r.title, r.toolName)) return decide(true, "kulo_tool", "Kulo MCP tool");
  if (r.posture !== "federated_os") {
    return decide(false, "other", "isolated main brain may only use available Kulo MCP tools and web search. For authorized local work use kulo_dispatch if available.", true);
  }
  const trusted = r.trustMode === "trusted";
  const home = r.homeDir ?? os.homedir();
  const c = classify(r);
  const abs = c.paths.map((p) => safeResolve(path.isAbsolute(p) ? p : p.startsWith("~/") ? path.join(home, p.slice(2)) : path.join(r.cwd, p)));
  const blocked = abs.find((p) => isMainBrainRedlinePath(p, home) || isProtectedAcpPath(p, c.category !== "read", r.kind, r.trustMode) || Boolean(r.isProtected?.(p)));
  if (blocked) {
    return decide(false, c.category, `protected path (${blocked}); credential stores, shell/launch hooks, system and Kulo state are never accessed by the main brain`, true);
  }
  const cmdText = c.command ?? (c.category === "other" ? r.title : "");
  const cmdRedline = cmdText ? findMainBrainCommandRedline(cmdText) : undefined;
  if (cmdRedline) {
    return decide(false, c.category === "other" ? "other" : "command", `destructive command blocked (${cmdRedline}). Explain the risk and ask for explicit authorization. Do not bypass this denial.`, true);
  }
  if (c.category === "command") {
    return trusted
      ? decide(true, "command", "trusted execution mode")
      : decide(false, "command", "sandboxed execution mode: this command is blocked. Use only approved operations within the original scope.");
  }
  if (c.category === "read") return decide(true, "read", "read-only operation");
  if (c.category === "other") {
    return trusted
      ? decide(true, "other", "trusted execution mode")
      : decide(false, "other", "sandboxed execution mode: unclassified native permission request");
  }
  if (trusted) return decide(true, "edit", "trusted execution mode");
  if (!abs.length) return decide(false, "edit", "sandboxed execution mode: edit target unknown");
  const roots = [r.cwd, os.tmpdir()].map(safeResolve);
  const outside = abs.find((p) => !roots.some((root) => within(p, root)));
  return outside
    ? decide(false, "edit", `sandboxed execution mode: ${outside} is outside the main-brain workspace (${roots[0]}). Only work in authorized directories.`)
    : decide(true, "edit", "inside the main-brain workspace");
}
