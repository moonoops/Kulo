import type path from "node:path";
import * as P from "@kulo/protocol";

const HARD_REDLINE_CMD_RE = new RegExp([
  String.raw`\b(?:sudo|su|doas|shutdown|reboot|halt|poweroff|mkfs\S*|fdisk|parted|launchctl|systemctl|crontab|visudo|dscl|osascript|sendmail|mailx)\b`,
  String.raw`\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|push\b|branch\s+-D\b|filter-branch|filter-repo)\b`,
  String.raw`\b(?:curl|wget)\b[^|;\n]*\|\s*(?:env\s+)?(?:ba|z|da|k)?sh\b`,
  String.raw`\b(?:curl|wget)\b[^;\n]*(?:--data(?:-raw|-binary|-urlencode)?\b|-d\b|-F\b|--form\b|-T\b|--upload-file\b|-X\s*(?:POST|PUT|PATCH|DELETE)\b)`,
  String.raw`\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx)\s+\/(?:\s|$)`,
  String.raw`\bchown\s+-R\s+\S+\s+\/(?:\s|$)`,
].join("|"), "i");

const HARD_SENSITIVE_PATH_RE = new RegExp([
  String.raw`(?:~|\/Users\/[^/\s"'` + "`" + String.raw`]+|\/home\/[^/\s"'` + "`" + String.raw`]+|\$\{?HOME\}?)\/\.(?:ssh|aws|gnupg|hermes|openclaw|kube|docker|netrc|zshrc|bashrc|bash_profile|profile|zprofile)\b`,
  String.raw`(?:^|[\s"'=:/])(?:\.ssh|\.aws|\.gnupg|\.hermes|\.openclaw|\.kulo-state|\.secure|Keychains|LaunchAgents|LaunchDaemons|credentials\.json|id_rsa|id_ed25519|authorized_keys)(?:[\s"'/:]|$)`,
  String.raw`(?:^|[\s"'=])\/etc\/(?:passwd|shadow|sudoers|hosts|ssh)\b`,
].join("|"), "i");

const SAFE_RO_BINS = new Set([
  "ls", "head", "tail", "cat", "wc", "grep", "rg", "find", "stat", "file", "pwd", "git",
]);
const SAFE_GIT_RO_SUBS = new Set(["status", "log", "diff", "show", "branch", "rev-parse"]);
const UNSAFE_FIND_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const UNSAFE_GIT_BRANCH_FLAGS = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force"]);

function splitShellArgs(segment: string): string[] | undefined {
  const args: string[] = [];
  let cur = "", q: "'" | '"' | undefined;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q) {
      if (ch === "\\" && q === '"' && i + 1 < segment.length) { cur += segment[++i]!; continue; }
      if (ch === q) { q = undefined; continue; }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === "\\" && i + 1 < segment.length) { cur += segment[++i]!; continue; }
    if (/\s/.test(ch)) { if (cur) { args.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (q) return undefined;
  if (cur) args.push(cur);
  return args;
}

function splitShellSegments(command: string): string[] | undefined {
  const segs: string[] = [];
  let cur = "", q: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!, next = command[i + 1];
    if (q) {
      if (ch === "\\" && q === '"' && i + 1 < command.length) { cur += ch + command[++i]!; continue; }
      if (ch === q) q = undefined;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "`" || (ch === "$" && next === "(") || (ch === "<" && next === "(") || (ch === ">" && next === "(")) return undefined;
    if (ch === ">" || (ch === "&" && next !== "&") || ch === "\n" || ch === "\r") return undefined;
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      segs.push(cur.trim()); cur = ""; i++; continue;
    }
    if (ch === ";" || ch === "|") { segs.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (q) return undefined;
  if (cur.trim()) segs.push(cur.trim());
  return segs.filter(Boolean);
}

/**
 * Hard security redline check for worker shell `execute` permission auto-approval.
 * Fails closed: returns true (must escalate, NEVER auto-approve) on catastrophic/destructive commands,
 * outward side effects (`git push`, `npm publish`), privilege escalation, persistence, exfil, or sensitive paths.
 */
export function hasHardExecuteRedline(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmed)) return true;
  if (P.classifyShellSafetyFloor(trimmed, { blockForcePush: true }).verdict !== "safe") return true;
  if (P.detectOutwardShellCommands(trimmed).length > 0) return true;
  if (HARD_REDLINE_CMD_RE.test(trimmed) || HARD_SENSITIVE_PATH_RE.test(trimmed)) return true;
  return false;
}

export interface EvaluateExecuteWorkerPermissionInput {
  command: string;
  trustMode: P.ExecutionTrustMode;
  readOnly: boolean;
  allowedRoots: readonly string[];
  baseCwd: string;
  pathApi: typeof path.posix | typeof path.win32;
  isInsideDir: (api: typeof path.posix | typeof path.win32, root: string, candidate: string) => boolean;
  sensitiveReadRe: RegExp;
}

/**
 * Pure leaf evaluator for worker ACP `execute` permissions.
 * - Hard redlines ALWAYS return false (fail-closed, even in `trusted` mode).
 * - In `trusted` mode + writable worker: returns true when zero hard redlines match.
 * - In `sandboxed` mode OR `read_only` worker: returns true ONLY for strictly safe read-only inspection
 *   commands whose path operands resolve inside `allowedRoots` with zero sensitive segments.
 */
export function evaluateExecuteWorkerPermission(input: EvaluateExecuteWorkerPermissionInput): boolean {
  const cmd = input.command.trim();
  if (!cmd || hasHardExecuteRedline(cmd)) return false;
  if (input.trustMode === "trusted" && !input.readOnly) return true;
  if (!input.allowedRoots.length) return false;

  const segments = splitShellSegments(cmd);
  if (!segments?.length) return false;
  for (const seg of segments) {
    const tokens = splitShellArgs(seg);
    if (!tokens?.length) return false;
    const base = tokens[0]!.split("/").at(-1)?.toLowerCase() ?? "";
    if (!SAFE_RO_BINS.has(base)) return false;
    if (base === "git") {
      let subIdx = 1;
      while (subIdx < tokens.length && tokens[subIdx]!.startsWith("-")) {
        const f = tokens[subIdx]!;
        subIdx += (f === "-C" || f === "-c" || f === "--git-dir" || f === "--work-tree") ? 2 : 1;
      }
      const sub = tokens[subIdx]?.toLowerCase() ?? "";
      if (!SAFE_GIT_RO_SUBS.has(sub)) return false;
      if (sub === "branch" && tokens.slice(subIdx + 1).some((a) => UNSAFE_GIT_BRANCH_FLAGS.has(a) || !a.startsWith("-"))) return false;
    }
    if (base === "find" && tokens.some((a) => UNSAFE_FIND_FLAGS.has(a))) return false;

    for (let i = 1; i < tokens.length; i++) {
      const arg = tokens[i]!;
      if (arg.startsWith("-")) continue;
      if (arg.startsWith("~")) return false;
      if (arg.includes("/") || arg === ".." || arg.startsWith("..")) {
        const resolved = input.pathApi.isAbsolute(arg) ? input.pathApi.resolve(arg) : input.pathApi.resolve(input.baseCwd, arg);
        if (resolved === input.pathApi.parse(resolved).root || input.sensitiveReadRe.test(resolved)) return false;
        if (!input.allowedRoots.some((root) => input.isInsideDir(input.pathApi, root, resolved))) return false;
      } else if (input.sensitiveReadRe.test(arg)) {
        return false;
      }
    }
  }
  return true;
}
