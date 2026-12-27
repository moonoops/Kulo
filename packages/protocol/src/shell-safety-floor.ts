/** Deterministic POSIX shell safety floor & outward-action classifier (zero deps, <= 32 KiB, depth <= 3). */

export type ShellSafetyVerdict = "safe" | "block" | "unreadable";
export interface ShellSafetyResult { verdict: ShellSafetyVerdict; reason?: string }
export interface ShellSafetyOptions { blockForcePush?: boolean }

const MAX_COMMAND_BYTES = 32 * 1024;
const MAX_NESTING_DEPTH = 3;
const SHELL_WRAPPERS = new Set("sudo doas env command nohup time nice exec builtin timeout stdbuf xargs".split(" "));
const INLINE_SHELLS = new Set("sh bash zsh dash ksh ash".split(" "));
const PROTECTED_TOP_DIRS = new Set(
  "/bin /sbin /usr /etc /var /lib /lib64 /opt /system /library /users /applications /volumes /boot /dev /proc /sys /root /home /private".split(" "),
);
const DISKUTIL_DESTRUCTIVE = new Set("erasedisk erasevolume eraseoptical zerodisk randomdisk partitiondisk reformat".split(" "));
const RAW_DISK_TOOLS = new Set("shred wipefs blkdiscard fdisk parted sgdisk".split(" "));
const SAFE_DEV_OUTPUTS = /^\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)$/i;
const FORK_BOMB_RE = /(?:^|[;&|\s\n])([A-Za-z_:]\w*)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;\s*\1(?:\s|$|[;&|])/;
const WRAPPER_VALUE_FLAGS: Record<string, RegExp> = {
  sudo: /^-(?:[EHPSnkKAbis]*[ugpChrtDRTUac]|-(?:user|group|prompt|close-from|host|role|type|chdir|chroot|command-timeout|other-user|auth-type|class))$/,
  doas: /^-[nsL]*[uC]$/,
  env: /^-(?:[i0v]*[uCSa]|-(?:unset|chdir|split-string|argv0))$/,
  nice: /^-(?:n|-adjustment)$/,
  timeout: /^-(?:[vfp]*[ks]|-(?:kill-after|signal))$/,
  stdbuf: /^-(?:[ioe]|-(?:input|output|error))$/,
  time: /^-(?:[fo]|-(?:format|output))$/,
  exec: /^-[cl]*a$/,
  xargs: /^-(?:[0prt]*[ILnPsadEJRS]|-(?:arg-file|delimiter|eof|replace|max-lines|max-args|max-procs|max-chars|process-slot-var))$/,
};
const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const GIT_PUSH_VALUE_FLAGS = new Set(["--push-option", "--repo", "--receive-pack", "--exec"]);
const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface TokenizeResult { ok: boolean; reason?: string; commands: string[][]; substitutions: string[] }

const isSubStart = (src: string, idx: number) => src[idx] === "`" || (src[idx] === "$" && src[idx + 1] === "(");

function tokenizePosix(input: string): TokenizeResult {
  if (Buffer.byteLength(input, "utf8") > MAX_COMMAND_BYTES) {
    return { ok: false, reason: "command_too_long", commands: [], substitutions: [] };
  }
  const commands: string[][] = [];
  const substitutions: string[] = [];
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let currentCmd: string[] = [];
  let currentWord = "";
  let inWord = false;
  const len = input.length;
  let i = 0;

  const abort = (reason: string): never => {
    throw reason;
  };
  const addWord = (part: string) => {
    inWord = true;
    currentWord += part;
  };
  const pushWord = () => {
    if (!inWord) return;
    currentCmd.push(currentWord);
    currentWord = "";
    inWord = false;
  };
  const pushCmd = () => {
    pushWord();
    if (!currentCmd.length) return;
    commands.push(currentCmd);
    currentCmd = [];
  };

  const scanUntil = (
    start: number,
    endCh: string,
    err: string,
    esc: "none" | "any" | "backtick" | "double",
    allowSub = false,
  ): [string, number] => {
    let j = start;
    let buf = "";
    while (j < len && input[j] !== endCh) {
      const c = input[j]!;
      if (c === "\\" && esc !== "none" && j + 1 < len) {
        const nxt = input[j + 1]!;
        if (esc === "any" || (esc === "backtick" ? "`\\$" : '"\\$`\n').includes(nxt)) {
          if (!(esc === "double" && nxt === "\n")) buf += nxt;
          j += 2;
          continue;
        }
      }
      if (allowSub && isSubStart(input, j)) {
        const next = scanSub(j);
        buf += input.slice(j, next);
        j = next;
        continue;
      }
      buf += c;
      j++;
    }
    return j >= len ? abort(err) : [buf, j + 1];
  };

  const consumeHeredocs = () => {
    while (pendingHeredocs.length) {
      const hd = pendingHeredocs.shift()!;
      let matched = false;
      while (i < len && !matched) {
        const nl = input.indexOf("\n", i);
        const line = input.slice(i, nl < 0 ? len : nl).replace(/\r$/, "");
        i = nl < 0 ? len : nl + 1;
        matched = (hd.stripTabs ? line.replace(/^\t+/, "") : line) === hd.delimiter;
      }
      if (!matched) abort("unclosed_heredoc");
    }
  };

  const scanArithmetic = (bodyStart: number): number => {
    let j = bodyStart;
    let depth = 1;
    while (j < len && depth > 0) {
      const ch = input[j]!;
      if (ch === "\\" && j + 1 < len) j += 2;
      else if (isSubStart(input, j)) j = scanSub(j);
      else if ((ch === "(" || ch === ")") && input[j + 1] === ch) {
        depth += ch === "(" ? 1 : -1;
        j += 2;
      } else j++;
    }
    return depth === 0 ? j : abort("unclosed_arithmetic");
  };

  const scanSub = (start: number): number => {
    if (input[start] === "`") {
      const [body, next] = scanUntil(start + 1, "`", "unclosed_backtick", "backtick");
      substitutions.push(body);
      return next;
    }
    if (input[start + 2] === "(") return scanArithmetic(start + 3);
    let j = start + 2;
    let depth = 1;
    while (j < len && depth > 0) {
      const ch = input[j]!;
      if (ch === "\\" && j + 1 < len) j += 2;
      else if (ch === "'") j = scanUntil(j + 1, "'", "unclosed_subshell", "none")[1];
      else if (ch === '"') j = scanUntil(j + 1, '"', "unclosed_subshell", "any", true)[1];
      else if (ch === "(") {
        depth++;
        j++;
      } else if (ch === ")" && --depth === 0) {
        substitutions.push(input.slice(start + 2, j));
        return j + 1;
      } else j++;
    }
    return abort("unclosed_subshell");
  };

  const scanHeredocStart = (): number => {
    if (input[i + 2] === "<") return i + 3;
    let j = i + 2;
    const stripTabs = input[j] === "-";
    if (stripTabs) j++;
    while (j < len && (input[j] === " " || input[j] === "\t")) j++;
    let delimiter = "";
    while (j < len && !" \t\r\n;&|()<>".includes(input[j]!)) {
      const dch = input[j]!;
      if (dch === "'" || dch === '"') {
        const [part, next] = scanUntil(j + 1, dch, "unclosed_heredoc_delimiter", dch === '"' ? "any" : "none");
        delimiter += part;
        j = next;
      } else if (dch === "\\" && j + 1 < len) {
        delimiter += input[j + 1]!;
        j += 2;
      } else delimiter += input[j++]!;
    }
    if (!delimiter) abort("missing_heredoc_delimiter");
    pendingHeredocs.push({ delimiter, stripTabs });
    return j;
  };

  try {
    while (i < len) {
      const ch = input[i]!;
      if (ch === "\n") {
        pushCmd();
        i++;
        consumeHeredocs();
      } else if (ch === " " || ch === "\t" || ch === "\r") {
        pushWord();
        i++;
      } else if (ch === "#" && !inWord) {
        const nl = input.indexOf("\n", i);
        i = nl < 0 ? len : nl;
      } else if (ch === "(" && input[i + 1] === "(" && !inWord) {
        pushCmd();
        i = scanArithmetic(i + 2);
      } else if (";(){}".includes(ch)) {
        if ((ch === "{" || ch === "}") && inWord) currentWord += ch;
        else pushCmd();
        i++;
      } else if (ch === "&" || ch === "|") {
        if (ch === "&" && i > 0 && (input[i - 1] === ">" || input[i - 1] === "<")) {
          addWord(ch);
          i++;
        } else {
          pushCmd();
          const two = (ch === "&" && input[i + 1] === "&") || (ch === "|" && (input[i + 1] === "|" || input[i + 1] === "&"));
          i += two ? 2 : 1;
        }
      } else if (ch === "<" && input[i + 1] === "<") {
        pushWord();
        i = scanHeredocStart();
      } else if (ch === "'" || ch === '"' || (ch === "$" && input[i + 1] === "'")) {
        const [part, next] = ch === "'"
          ? scanUntil(i + 1, "'", "unclosed_single_quote", "none")
          : ch === '"'
            ? scanUntil(i + 1, '"', "unclosed_double_quote", "double", true)
            : scanUntil(i + 2, "'", "unclosed_ansi_quote", "any");
        addWord(part);
        i = next;
      } else if (isSubStart(input, i)) {
        const next = scanSub(i);
        addWord(input.slice(i, next));
        i = next;
      } else if (ch === "\\" && i + 1 < len) {
        if (input[i + 1] !== "\n") addWord(input[i + 1]!);
        i += 2;
      } else {
        addWord(ch);
        i++;
      }
    }
    pushCmd();
    if (pendingHeredocs.length) abort("unclosed_heredoc");
    return { ok: true, commands, substitutions };
  } catch (err) {
    if (typeof err === "string") return { ok: false, reason: err, commands, substitutions };
    throw err;
  }
}

const commandBasename = (word: string) => word.slice(word.lastIndexOf("/") + 1).toLowerCase();
const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const buildEnvSplitCommand = (rawSplit: string, rest: readonly string[]) => {
  const cleaned = rawSplit.replace(/(?:^|[ \t])#[^\r\n]*/g, "").replace(/[\r\n\v\f]+/g, " ");
  return ["env", cleaned, ...rest.map(shellQuote)].join(" ");
};

function extractEnvSplitStrings(words: readonly string[], wrappers: ReadonlySet<string>): string[] {
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (ASSIGN_RE.test(w)) {
      idx++;
      continue;
    }
    const base = commandBasename(w);
    if (!wrappers.has(base)) break;
    idx++;
    const valFlagRe = WRAPPER_VALUE_FLAGS[base];
    while (idx < words.length) {
      const arg = words[idx]!;
      if (arg === "--") {
        idx++;
        break;
      }
      if (base === "env" && (arg === "-S" || arg === "--split-string" || /^-[i0v]+S$/.test(arg)) && idx + 1 < words.length) {
        return [buildEnvSplitCommand(words[idx + 1]!, words.slice(idx + 2))];
      }
      if (base === "env" && arg.startsWith("--split-string=")) {
        return [buildEnvSplitCommand(arg.slice("--split-string=".length), words.slice(idx + 1))];
      }
      if ((base === "env" && (arg === "-" || ASSIGN_RE.test(arg))) || (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(arg))) idx++;
      else if (arg.startsWith("-") && arg.length > 1) idx += valFlagRe?.test(arg) ? 2 : 1;
      else break;
    }
  }
  return [];
}

function stripLeadingAssignmentsAndWrappers(words: readonly string[], wrappers: ReadonlySet<string> = SHELL_WRAPPERS): string[] {
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (ASSIGN_RE.test(w)) {
      idx++;
      continue;
    }
    const base = commandBasename(w);
    if (!wrappers.has(base)) break;
    idx++;
    const valFlagRe = WRAPPER_VALUE_FLAGS[base];
    while (idx < words.length) {
      const arg = words[idx]!;
      if (arg === "--") {
        idx++;
        break;
      }
      if ((base === "env" && (arg === "-" || ASSIGN_RE.test(arg))) || (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(arg))) idx++;
      else if (arg.startsWith("-") && arg.length > 1) idx += valFlagRe?.test(arg) ? 2 : 1;
      else break;
    }
  }
  return words.slice(idx);
}

function skipGitGlobalFlags(words: readonly string[]): number {
  let i = 1;
  while (i < words.length) {
    const arg = words[i]!;
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) i += 2;
    else if (arg.startsWith("-")) i++;
    else break;
  }
  return i;
}

export function isGitForcePushCommand(stripped: readonly string[]): boolean {
  if (commandBasename(stripped[0] ?? "") !== "git") return false;
  const subIdx = skipGitGlobalFlags(stripped);
  if ((stripped[subIdx] ?? "").toLowerCase() !== "push") return false;
  let afterDoubleDash = false;
  for (let i = subIdx + 1; i < stripped.length; i++) {
    const a = stripped[i]!;
    if (!afterDoubleDash) {
      if (a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (
        a === "--force" ||
        a === "--force-with-lease" ||
        a.startsWith("--force-with-lease=") ||
        a === "--force-if-includes" ||
        a === "--mirror"
      ) {
        return true;
      }
      if (GIT_PUSH_VALUE_FLAGS.has(a)) {
        i++;
        continue;
      }
      if (a.startsWith("--")) continue;
      if (a.startsWith("-") && a.length > 1) {
        for (let k = 1; k < a.length; k++) {
          const ch = a[k]!;
          if (ch === "f") return true;
          if (ch === "o") {
            if (k === a.length - 1) i++;
            break;
          }
        }
        continue;
      }
    }
    if (a.startsWith("+") && a.length > 1) return true;
  }
  return false;
}

export function isCatastrophicRmTarget(rawOperand: string): string | undefined {
  const trimmed = rawOperand.trim();
  if (!trimmed) return undefined;
  if (/^(?:~|\$HOME|\$\{HOME\})(?:\/\*?)?$/i.test(trimmed)) return "recursive_delete_home";
  const stripped = /\/\*+$/.test(trimmed) ? (trimmed.replace(/\/\*+$/, "") || "/") : trimmed;
  if (!stripped.startsWith("/")) return undefined;
  const stack: string[] = [];
  for (const part of stripped.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  const norm = "/" + stack.join("/");
  if (norm === "/") return "recursive_delete_root";
  return PROTECTED_TOP_DIRS.has(norm.toLowerCase()) ? `recursive_delete_system_dir:${norm}` : undefined;
}

function extractInlineShellScript(words: readonly string[]): string | undefined {
  if (words.length < 3 || !INLINE_SHELLS.has(commandBasename(words[0]!))) return undefined;
  for (let i = 1; i < words.length; i++) {
    const arg = words[i]!;
    if (arg === "--") break;
    if (arg === "-c" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c"))) {
      let j = i + 1;
      while (j < words.length && /^-[a-zA-Z]+$/.test(words[j]!)) j++;
      if (words[j] === "--") j++;
      return words[j];
    }
  }
  return undefined;
}

export interface VisitShellCommandsOptions {
  strict?: boolean;
  wrappers?: ReadonlySet<string>;
  onScript?: (script: string) => ShellSafetyResult | undefined;
}

function walkShellTree(
  command: string,
  depth: number,
  opts: VisitShellCommandsOptions,
  onCommand: (base: string, stripped: readonly string[]) => ShellSafetyResult | undefined,
): ShellSafetyResult {
  const strict = opts.strict !== false;
  const wrappers = opts.wrappers ?? SHELL_WRAPPERS;
  if (!command || !command.trim() || (!strict && depth > MAX_NESTING_DEPTH)) return { verdict: "safe" };
  if (strict && FORK_BOMB_RE.test(command)) return { verdict: "block", reason: "fork_bomb" };
  const parsed = tokenizePosix(command);
  if (!parsed.ok) return strict ? { verdict: "unreadable", reason: parsed.reason } : { verdict: "safe" };
  for (const sub of parsed.substitutions) {
    if (strict && depth >= MAX_NESTING_DEPTH) return { verdict: "unreadable", reason: "shell_nesting_limit" };
    const res = walkShellTree(sub, depth + 1, opts, onCommand);
    if (strict && res.verdict !== "safe") return res;
  }
  for (const words of parsed.commands) {
    for (const splitCmd of extractEnvSplitStrings(words, wrappers)) {
      if (strict && depth >= MAX_NESTING_DEPTH) return { verdict: "unreadable", reason: "shell_nesting_limit" };
      const res = walkShellTree(splitCmd, depth + 1, opts, onCommand);
      if (strict && res.verdict !== "safe") return res;
    }
    const stripped = stripLeadingAssignmentsAndWrappers(words, wrappers);
    if (!stripped.length) continue;
    const nested = extractInlineShellScript(stripped);
    if (nested !== undefined) {
      if (strict && depth >= MAX_NESTING_DEPTH) return { verdict: "unreadable", reason: "shell_nesting_limit" };
      const res = walkShellTree(nested, depth + 1, opts, onCommand);
      if (strict && res.verdict !== "safe") return res;
    }
    const hit = onCommand(commandBasename(stripped[0]!), stripped);
    if (strict && hit && hit.verdict !== "safe") return hit;
  }
  if (opts.onScript) {
    const scriptHit = opts.onScript(command);
    if (strict && scriptHit && scriptHit.verdict !== "safe") return scriptHit;
  }
  return { verdict: "safe" };
}

export function visitShellCommands(
  command: string,
  onCommand: (base: string, stripped: readonly string[]) => ShellSafetyResult | undefined,
  opts: VisitShellCommandsOptions = {},
): ShellSafetyResult {
  return walkShellTree(command, 0, opts, onCommand);
}

/** Classifies a POSIX shell command string against Kulo's deterministic safety floor. */
export function classifyShellSafetyFloor(command: string, options: ShellSafetyOptions = {}): ShellSafetyResult {
  return walkShellTree(command, 0, { strict: true }, (base, stripped) => {
    if (base === "rm") {
      const dd = stripped.indexOf("--", 1);
      const before = dd < 0 ? stripped.slice(1) : stripped.slice(1, dd);
      const recursive = before.some((a) => a === "--recursive" || (a.startsWith("-") && !a.startsWith("--") && /[rR]/.test(a.slice(1))));
      const operands = [...before.filter((a) => !a.startsWith("-") || a.length === 1), ...(dd < 0 ? [] : stripped.slice(dd + 1))];
      const hit = recursive ? operands.map(isCatastrophicRmTarget).find(Boolean) : undefined;
      return hit ? { verdict: "block", reason: hit } : undefined;
    }
    if (/^(?:mkfs(?:\.|$)|newfs(?:_|$)|mke2fs$|mkswap$)/.test(base)) {
      return { verdict: "block", reason: `format_filesystem:${base}` };
    }
    if (base === "diskutil") {
      const sub = (stripped[1] ?? "").toLowerCase();
      const sub2 = (stripped[2] ?? "").toLowerCase();
      if (DISKUTIL_DESTRUCTIVE.has(sub) || (sub === "apfs" && (sub2 === "deletecontainer" || sub2 === "deletevolume"))) {
        return { verdict: "block", reason: `diskutil_destructive:${sub}` };
      }
    }
    if (base === "dd") {
      const dev = stripped.slice(1).find((a) => /^of=\/dev\//i.test(a) && !SAFE_DEV_OUTPUTS.test(a.slice(3)));
      if (dev) return { verdict: "block", reason: `dd_raw_device:${dev.slice(3)}` };
    }
    if (RAW_DISK_TOOLS.has(base) && stripped.slice(1).some((a) => /^\/dev\//i.test(a) && !SAFE_DEV_OUTPUTS.test(a))) {
      return { verdict: "block", reason: `raw_disk_tool:${base}` };
    }
    if (options.blockForcePush && base === "git" && isGitForcePushCommand(stripped)) {
      return { verdict: "block", reason: "git_force_push" };
    }
    return undefined;
  });
}

const SINGLE_SUB_OUTWARD: Record<string, readonly [string, boolean]> = {
  npm: ["publish", true], pnpm: ["publish", true], yarn: ["publish", true], cargo: ["publish", true],
  twine: ["upload", false], docker: ["push", false], podman: ["push", false],
};
const GH_OUTWARD: Record<string, Set<string>> = {
  pr: new Set(["create", "merge", "comment", "review"]), issue: new Set(["create", "comment"]), release: new Set(["create"]),
};

/** Extracts normalized labels for outward side-effect commands (`git push`, `npm publish`, `gh pr create`, etc.). */
export function detectOutwardShellCommands(command: string): string[] {
  const out = new Set<string>();
  walkShellTree(command, 0, { strict: false }, (base, stripped) => {
    const hasDryRun = stripped.some((arg) => arg === "--dry-run" || arg === "-n");
    if (base === "git") {
      if ((stripped[skipGitGlobalFlags(stripped)] ?? "").toLowerCase() === "push" && !hasDryRun) out.add("shell:git push");
    } else if (SINGLE_SUB_OUTWARD[base]) {
      const [want, respectsDryRun] = SINGLE_SUB_OUTWARD[base]!;
      const sub = stripped.slice(1).find((arg) => !arg.startsWith("-"))?.toLowerCase();
      if (sub === want && (!respectsDryRun || !hasDryRun)) out.add(`shell:${base} ${sub}`);
    } else if (base === "gh") {
      const [s1, s2] = stripped.slice(1).filter((arg) => !arg.startsWith("-")).map((a) => a.toLowerCase());
      if (s1 && s2 && GH_OUTWARD[s1]?.has(s2)) out.add(`shell:gh ${s1} ${s2}`);
    }
    return undefined;
  });
  return [...out];
}

const EXTERNAL_TOOL_PREFIX_RE = /^(?:bash|shell|terminal|run(?:_command)?|exec(?:ute)?)\s*[:\-]?\s+/i;

/** Extracts outward side-effect command labels from external CLI tool-event summaries. */
export function detectOutwardShellCommandsFromToolText(toolText: string): string[] {
  const trimmed = toolText.trim();
  return trimmed ? detectOutwardShellCommands(trimmed.replace(EXTERNAL_TOOL_PREFIX_RE, "")) : [];
}
