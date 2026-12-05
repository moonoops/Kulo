/**
 * Deterministic POSIX shell safety floor & outward-action classifier shared across
 * Hub orchestrator bash, built-in Worker bash, Host maintenance actions, and external CLI logs.
 *
 * Zero external dependencies; bounded to 32 KiB input and 3 nested `sh -c` levels.
 */

export type ShellSafetyVerdict = "safe" | "block" | "unreadable";
export interface ShellSafetyResult { verdict: ShellSafetyVerdict; reason?: string }
export interface ShellSafetyOptions {
  /** Also block destructive force pushes (`git push --force` / `-f`). Enabled for background Workers. */
  blockForcePush?: boolean;
}

const MAX_COMMAND_BYTES = 32 * 1024;
const MAX_NESTING_DEPTH = 3;
const SHELL_WRAPPERS = new Set(["sudo", "doas", "env", "command", "nohup", "time", "nice", "exec", "builtin", "timeout", "stdbuf"]);
const INLINE_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const PROTECTED_TOP_DIRS = new Set([
  "/bin", "/sbin", "/usr", "/etc", "/var", "/lib", "/lib64", "/opt", "/system", "/library",
  "/users", "/applications", "/volumes", "/boot", "/dev", "/proc", "/sys", "/root", "/home", "/private",
]);
const DISKUTIL_DESTRUCTIVE = new Set(["erasedisk", "erasevolume", "eraseoptical", "zerodisk", "randomdisk", "partitiondisk", "reformat"]);
const RAW_DISK_TOOLS = new Set(["shred", "wipefs", "blkdiscard", "fdisk", "parted", "sgdisk"]);
const SAFE_DEV_OUTPUTS = /^\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)$/i;
const FORK_BOMB_RE = /(?:^|[;&|\s\n])([A-Za-z_:]\w*)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;\s*\1(?:\s|$|[;&|])/;
const WRAPPER_VALUE_FLAGS: Record<string, RegExp> = {
  sudo: /^-[ugpChrt]$/, doas: /^-[uC]$/, env: /^-[uCS]$/, nice: /^-n$/, timeout: /^-[ks]$/,
};

interface TokenizeResult { ok: boolean; reason?: string; commands: string[][]; substitutions: string[] }

const isWordBoundary = (ch: string) => " \t\r\n;&|()".includes(ch);

/** Lightweight POSIX lexer supporting quotes, escapes, `#` comments, `$((...))`/`((...))`, heredocs, and `$(...)`/backticks. */
function tokenizePosix(input: string): TokenizeResult {
  if (Buffer.byteLength(input, "utf8") > MAX_COMMAND_BYTES) {
    return { ok: false, reason: "command_too_long", commands: [], substitutions: [] };
  }
  const commands: string[][] = [], substitutions: string[] = [];
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let currentCmd: string[] = [], currentWord = "", inWord = false;
  const fail = (reason: string): TokenizeResult => ({ ok: false, reason, commands, substitutions });
  const pushWord = () => { if (inWord) { currentCmd.push(currentWord); currentWord = ""; inWord = false; } };
  const pushCmd = () => { pushWord(); if (currentCmd.length) { commands.push(currentCmd); currentCmd = []; } };

  const len = input.length;
  let i = 0;

  const consumeHeredocsAfterNewline = (): boolean => {
    while (pendingHeredocs.length) {
      const hd = pendingHeredocs.shift()!;
      let matched = false;
      while (i < len) {
        const lineEnd = input.indexOf("\n", i);
        let line = input.slice(i, lineEnd < 0 ? len : lineEnd);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        i = lineEnd < 0 ? len : lineEnd + 1;
        if ((hd.stripTabs ? line.replace(/^\t+/, "") : line) === hd.delimiter) { matched = true; break; }
      }
      if (!matched) return false;
    }
    return true;
  };

  const consumeBacktick = (start: number): { next: number; ok: boolean; reason?: string } => {
    let j = start + 1, body = "";
    while (j < len) {
      const ch = input[j]!;
      if (ch === "\\" && j + 1 < len && "`\\$".includes(input[j + 1]!)) { body += input[j + 1]!; j += 2; continue; }
      if (ch === "`") { substitutions.push(body); return { next: j + 1, ok: true }; }
      body += ch; j++;
    }
    return { next: j, ok: false, reason: "unclosed_backtick" };
  };

  const consumeArithmetic = (bodyStart: number): { next: number; ok: boolean; reason?: string } => {
    let j = bodyStart, depth = 1;
    while (j < len && depth > 0) {
      const ch = input[j]!;
      if (ch === "\\" && j + 1 < len) { j += 2; continue; }
      if (ch === "$" && input[j + 1] === "(") {
        const sub = consumeDollarParen(j);
        if (!sub.ok) return { next: sub.next, ok: false, reason: sub.reason ?? "unclosed_subshell" };
        j = sub.next; continue;
      }
      if (ch === "`") {
        const sub = consumeBacktick(j);
        if (!sub.ok) return sub;
        j = sub.next; continue;
      }
      if (ch === "(" && input[j + 1] === "(") { depth++; j += 2; continue; }
      if (ch === ")" && input[j + 1] === ")") { depth--; j += 2; continue; }
      j++;
    }
    return depth === 0 ? { next: j, ok: true } : { next: j, ok: false, reason: "unclosed_arithmetic" };
  };

  const consumeDollarParen = (start: number): { next: number; ok: boolean; reason?: string } => {
    if (input[start + 2] === "(") return consumeArithmetic(start + 3);
    let j = start + 2, depth = 1, inSingle = false, inDouble = false;
    while (j < len && depth > 0) {
      const ch = input[j]!;
      if (inSingle) { if (ch === "'") inSingle = false; j++; continue; }
      if (ch === "\\" && j + 1 < len) { j += 2; continue; }
      if (inDouble) {
        if (ch === '"') inDouble = false;
        else if (ch === "$" && input[j + 1] === "(") {
          const sub = consumeDollarParen(j); if (!sub.ok) return sub; j = sub.next; continue;
        } else if (ch === "`") {
          const sub = consumeBacktick(j); if (!sub.ok) return sub; j = sub.next; continue;
        }
        j++; continue;
      }
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) {
        substitutions.push(input.slice(start + 2, j));
        return { next: j + 1, ok: true };
      }
      j++;
    }
    return { next: j, ok: false, reason: "unclosed_subshell" };
  };

  while (i < len) {
    const ch = input[i]!;
    if (ch === "\n") {
      pushCmd(); i++;
      if (pendingHeredocs.length && !consumeHeredocsAfterNewline()) return fail("unclosed_heredoc");
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") { pushWord(); i++; continue; }
    if (ch === "#" && !inWord) { const nl = input.indexOf("\n", i); i = nl < 0 ? len : nl; continue; }
    if (ch === "(" && input[i + 1] === "(" && !inWord) {
      pushCmd();
      const arith = consumeArithmetic(i + 2);
      if (!arith.ok) return fail(arith.reason ?? "unclosed_arithmetic");
      i = arith.next; continue;
    }
    if (";(){}".includes(ch)) {
      if ((ch === "{" || ch === "}") && inWord) { currentWord += ch; i++; continue; }
      pushCmd(); i++; continue;
    }
    if (ch === "&" || ch === "|") {
      if (ch === "&" && i > 0 && (input[i - 1] === ">" || input[i - 1] === "<")) {
        currentWord += ch; inWord = true; i++; continue;
      }
      pushCmd();
      i += (ch === "&" && input[i + 1] === "&") || (ch === "|" && (input[i + 1] === "|" || input[i + 1] === "&")) ? 2 : 1;
      continue;
    }
    if (ch === "<" && input[i + 1] === "<") {
      pushWord();
      if (input[i + 2] === "<") { i += 3; continue; }
      let j = i + 2, stripTabs = false;
      if (input[j] === "-") { stripTabs = true; j++; }
      while (j < len && (input[j] === " " || input[j] === "\t")) j++;
      let delimiter = "";
      while (j < len && !isWordBoundary(input[j]!) && input[j] !== "<" && input[j] !== ">") {
        const dch = input[j]!;
        if (dch === "'" || dch === '"') {
          j++;
          while (j < len && input[j] !== dch) {
            if (dch === '"' && input[j] === "\\" && j + 1 < len) { delimiter += input[j + 1]!; j += 2; continue; }
            delimiter += input[j++]!;
          }
          if (j >= len) return fail("unclosed_heredoc_delimiter");
          j++;
        } else if (dch === "\\" && j + 1 < len) { delimiter += input[j + 1]!; j += 2; }
        else { delimiter += dch; j++; }
      }
      if (!delimiter) return fail("missing_heredoc_delimiter");
      pendingHeredocs.push({ delimiter, stripTabs });
      i = j; continue;
    }
    if (ch === "'") {
      inWord = true;
      const close = input.indexOf("'", i + 1);
      if (close < 0) return fail("unclosed_single_quote");
      currentWord += input.slice(i + 1, close); i = close + 1; continue;
    }
    if (ch === "$" && input[i + 1] === "'") {
      inWord = true;
      let j = i + 2;
      while (j < len && input[j] !== "'") {
        if (input[j] === "\\" && j + 1 < len) { currentWord += input[j + 1]!; j += 2; continue; }
        currentWord += input[j++]!;
      }
      if (j >= len) return fail("unclosed_ansi_quote");
      i = j + 1; continue;
    }
    if (ch === '"') {
      inWord = true;
      let j = i + 1;
      while (j < len && input[j] !== '"') {
        const dch = input[j]!;
        if (dch === "\\" && j + 1 < len) {
          const nxt = input[j + 1]!;
          if (nxt === "\n") { j += 2; continue; }
          if ('"\\$`'.includes(nxt)) { currentWord += nxt; j += 2; continue; }
        }
        if (dch === "$" && input[j + 1] === "(") {
          const sub = consumeDollarParen(j);
          if (!sub.ok) return fail("unclosed_subshell");
          currentWord += input.slice(j, sub.next); j = sub.next; continue;
        }
        if (dch === "`") {
          const sub = consumeBacktick(j);
          if (!sub.ok) return fail("unclosed_backtick");
          currentWord += input.slice(j, sub.next); j = sub.next; continue;
        }
        currentWord += dch; j++;
      }
      if (j >= len) return fail("unclosed_double_quote");
      i = j + 1; continue;
    }
    if (ch === "$" && input[i + 1] === "(") {
      inWord = true;
      const sub = consumeDollarParen(i);
      if (!sub.ok) return fail("unclosed_subshell");
      currentWord += input.slice(i, sub.next); i = sub.next; continue;
    }
    if (ch === "`") {
      inWord = true;
      const sub = consumeBacktick(i);
      if (!sub.ok) return fail("unclosed_backtick");
      currentWord += input.slice(i, sub.next); i = sub.next; continue;
    }
    if (ch === "\\" && i + 1 < len) {
      if (input[i + 1] === "\n") { i += 2; continue; }
      inWord = true; currentWord += input[i + 1]!; i += 2; continue;
    }
    inWord = true; currentWord += ch; i++;
  }

  pushCmd();
  return pendingHeredocs.length ? fail("unclosed_heredoc") : { ok: true, commands, substitutions };
}

const commandBasename = (word: string) => {
  const slash = word.lastIndexOf("/");
  return (slash >= 0 ? word.slice(slash + 1) : word).toLowerCase();
};

function stripLeadingAssignmentsAndWrappers(words: readonly string[]): string[] {
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { idx++; continue; }
    const base = commandBasename(w);
    if (!SHELL_WRAPPERS.has(base)) break;
    idx++;
    const valFlagRe = WRAPPER_VALUE_FLAGS[base];
    while (idx < words.length) {
      const arg = words[idx]!;
      if (arg === "--") { idx++; break; }
      if ((base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))
        || (base === "timeout" && idx > 0 && /^\d+(?:\.\d+)?[smhd]?$/.test(arg))) { idx++; continue; }
      if (arg.startsWith("-") && arg.length > 1) { idx += valFlagRe?.test(arg) ? 2 : 1; continue; }
      break;
    }
  }
  return words.slice(idx);
}

function skipGitGlobalFlags(words: readonly string[]): number {
  let i = 1;
  while (i < words.length) {
    const arg = words[i]!;
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") { i += 2; continue; }
    if (arg.startsWith("-")) { i++; continue; }
    break;
  }
  return i;
}

function normalizePosixTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(?:~|\$HOME|\$\{HOME\})(?:\/\*?)?$/i.test(trimmed)) return "$HOME";
  const stripped = /\/\*+$/.test(trimmed) ? (trimmed.replace(/\/\*+$/, "") || "/") : trimmed;
  if (!stripped.startsWith("/")) return stripped;
  const stack: string[] = [];
  for (const part of stripped.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return "/" + stack.join("/");
}

function isCatastrophicRmTarget(rawOperand: string): string | undefined {
  const norm = normalizePosixTarget(rawOperand);
  if (!norm) return undefined;
  if (norm === "/") return "recursive_delete_root";
  if (norm === "$HOME") return "recursive_delete_home";
  return PROTECTED_TOP_DIRS.has(norm.toLowerCase()) ? `recursive_delete_system_dir:${norm}` : undefined;
}

function extractInlineShellScript(words: readonly string[]): string | undefined {
  if (words.length < 3 || !INLINE_SHELLS.has(commandBasename(words[0]!))) return undefined;
  for (let i = 1; i < words.length; i++) {
    const arg = words[i]!;
    if (arg === "--") break;
    if (arg === "-c" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c"))) return words[i + 1];
  }
  return undefined;
}

function classifySingleCommand(words: readonly string[], depth: number, options: ShellSafetyOptions): ShellSafetyResult {
  const stripped = stripLeadingAssignmentsAndWrappers(words);
  if (!stripped.length) return { verdict: "safe" };
  const base = commandBasename(stripped[0]!);

  const nestedScript = extractInlineShellScript(stripped);
  if (nestedScript !== undefined) {
    if (depth >= MAX_NESTING_DEPTH) return { verdict: "unreadable", reason: "shell_nesting_limit" };
    const nested = classifyShellSafetyFloorInternal(nestedScript, depth + 1, options);
    if (nested.verdict !== "safe") return nested;
  }

  // 1. Recursive `rm` against root, $HOME, or top-level system directories
  if (base === "rm") {
    let recursive = false, endOfFlags = false;
    const operands: string[] = [];
    for (let i = 1; i < stripped.length; i++) {
      const arg = stripped[i]!;
      if (!endOfFlags && arg === "--") { endOfFlags = true; continue; }
      if (!endOfFlags && arg.startsWith("-") && arg.length > 1) {
        if (arg === "--recursive" || (!arg.startsWith("--") && /[rR]/.test(arg.slice(1)))) recursive = true;
        continue;
      }
      operands.push(arg);
    }
    if (recursive) {
      for (const op of operands) {
        const hit = isCatastrophicRmTarget(op);
        if (hit) return { verdict: "block", reason: hit };
      }
    }
    return { verdict: "safe" };
  }

  // 2. Filesystem formatting / block-device wiping
  if (base === "mkfs" || base.startsWith("mkfs.") || base === "newfs" || base.startsWith("newfs_") || base === "mke2fs" || base === "mkswap") {
    return { verdict: "block", reason: `format_filesystem:${base}` };
  }
  if (base === "diskutil") {
    const sub = (stripped[1] ?? "").toLowerCase(), sub2 = (stripped[2] ?? "").toLowerCase();
    if (DISKUTIL_DESTRUCTIVE.has(sub) || (sub === "apfs" && (sub2 === "deletecontainer" || sub2 === "deletevolume"))) {
      return { verdict: "block", reason: `diskutil_destructive:${sub}` };
    }
  }
  if (base === "dd") {
    for (const arg of stripped.slice(1)) {
      if (/^of=\/dev\//i.test(arg) && !SAFE_DEV_OUTPUTS.test(arg.slice(3))) {
        return { verdict: "block", reason: `dd_raw_device:${arg.slice(3)}` };
      }
    }
  }
  if (RAW_DISK_TOOLS.has(base) && stripped.slice(1).some((arg) => /^\/dev\//i.test(arg) && !SAFE_DEV_OUTPUTS.test(arg))) {
    return { verdict: "block", reason: `raw_disk_tool:${base}` };
  }

  if (options.blockForcePush && base === "git") {
    const subIdx = skipGitGlobalFlags(stripped);
    if ((stripped[subIdx] ?? "").toLowerCase() === "push") {
      const isForce = stripped.slice(subIdx + 1).some((arg) =>
        arg === "--force" || arg === "-f" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("f")),
      );
      if (isForce) return { verdict: "block", reason: "git_force_push" };
    }
  }
  return { verdict: "safe" };
}

function classifyShellSafetyFloorInternal(command: string, depth: number, options: ShellSafetyOptions): ShellSafetyResult {
  if (!command || !command.trim()) return { verdict: "safe" };
  if (FORK_BOMB_RE.test(command)) return { verdict: "block", reason: "fork_bomb" };
  const parsed = tokenizePosix(command);
  if (!parsed.ok) return { verdict: "unreadable", reason: parsed.reason };
  for (const sub of parsed.substitutions) {
    if (depth >= MAX_NESTING_DEPTH) return { verdict: "unreadable", reason: "shell_nesting_limit" };
    const res = classifyShellSafetyFloorInternal(sub, depth + 1, options);
    if (res.verdict !== "safe") return res;
  }
  for (const words of parsed.commands) {
    const res = classifySingleCommand(words, depth, options);
    if (res.verdict !== "safe") return res;
  }
  return { verdict: "safe" };
}

/**
 * Classifies a POSIX shell command string against Kulo's deterministic safety floor.
 * - `"block"`: definitely catastrophic (root/home/system rm -r, mkfs, diskutil erase, raw dd, fork bomb).
 * - `"unreadable"`: unparseable or exceeds size/nesting bounds (callers decide fail-closed vs warn).
 * - `"safe"`: cleared by the static floor (subject to OS sandbox & path policies).
 */
export function classifyShellSafetyFloor(command: string, options: ShellSafetyOptions = {}): ShellSafetyResult {
  return classifyShellSafetyFloorInternal(command, 0, options);
}

const SINGLE_SUB_OUTWARD: Record<string, { sub: string; respectsDryRun: boolean }> = {
  npm: { sub: "publish", respectsDryRun: true },
  pnpm: { sub: "publish", respectsDryRun: true },
  yarn: { sub: "publish", respectsDryRun: true },
  cargo: { sub: "publish", respectsDryRun: true },
  twine: { sub: "upload", respectsDryRun: false },
  docker: { sub: "push", respectsDryRun: false },
  podman: { sub: "push", respectsDryRun: false },
};

const GH_OUTWARD: Record<string, Set<string>> = {
  pr: new Set(["create", "merge", "comment", "review"]),
  issue: new Set(["create", "comment"]),
  release: new Set(["create"]),
};

function detectOutwardInSingleCommand(words: readonly string[], depth: number, out: Set<string>): void {
  const stripped = stripLeadingAssignmentsAndWrappers(words);
  if (!stripped.length) return;
  const base = commandBasename(stripped[0]!);
  const nestedScript = extractInlineShellScript(stripped);
  if (nestedScript !== undefined && depth < MAX_NESTING_DEPTH) detectOutwardInternal(nestedScript, depth + 1, out);

  const hasDryRun = stripped.some((arg) => arg === "--dry-run" || arg === "-n");
  if (base === "git") {
    if ((stripped[skipGitGlobalFlags(stripped)] ?? "").toLowerCase() === "push" && !hasDryRun) out.add("shell:git push");
    return;
  }
  const simpleRule = SINGLE_SUB_OUTWARD[base];
  if (simpleRule) {
    const sub = stripped.slice(1).find((arg) => !arg.startsWith("-"))?.toLowerCase();
    if (sub === simpleRule.sub && (!simpleRule.respectsDryRun || !hasDryRun)) out.add(`shell:${base} ${sub}`);
    return;
  }
  if (base === "gh") {
    const [sub1, sub2] = stripped.slice(1).filter((arg) => !arg.startsWith("-")).map((a) => a.toLowerCase());
    if (sub1 && sub2 && GH_OUTWARD[sub1]?.has(sub2)) out.add(`shell:gh ${sub1} ${sub2}`);
  }
}

function detectOutwardInternal(command: string, depth: number, out: Set<string>): void {
  if (!command || !command.trim() || depth > MAX_NESTING_DEPTH) return;
  const parsed = tokenizePosix(command);
  if (!parsed.ok) return;
  for (const sub of parsed.substitutions) detectOutwardInternal(sub, depth + 1, out);
  for (const words of parsed.commands) detectOutwardInSingleCommand(words, depth, out);
}

/** Extracts normalized labels for outward side-effect commands (`git push`, `npm publish`, `gh pr create`, etc.). */
export function detectOutwardShellCommands(command: string): string[] {
  const out = new Set<string>();
  detectOutwardInternal(command, 0, out);
  return [...out];
}

const EXTERNAL_TOOL_PREFIX_RE = /^(?:bash|shell|terminal|run(?:_command)?|exec(?:ute)?)\s*[:\-]?\s+/i;

/** Extracts outward side-effect command labels from external CLI tool-event summaries. */
export function detectOutwardShellCommandsFromToolText(toolText: string): string[] {
  const trimmed = toolText.trim();
  return trimmed ? detectOutwardShellCommands(trimmed.replace(EXTERNAL_TOOL_PREFIX_RE, "")) : [];
}
