import { stripVTControlCharacters } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { ShellOutputSkip } from "@earendil-works/pi-durable/env";
import {
  createBashTool, createEditTool, createPowerShellTool, createReadTool, createWriteTool, type ReadToolOptions,
} from "@earendil-works/pi-durable/tools";

const MAX_CAPTURE = 8 * 1024 * 1024;
const MAX_IN_FLIGHT = 32 * 1024 * 1024;
const MAX_INLINE = 24_000;
const FAILURE = /\b(?:FAIL(?:ED|URE)?|(?:[a-z]{1,32})?(?:errors?|exception)|fatal|panic|traceback|denied|timeout|segfault|killed|aborted|not found|TS\d{3,6})\b|[×✗✘]|失败|错误|异常/iu;
const PROGRESS = /^\s*(?:[⠁-⣿]|\[[#= >.-]{3,}\]|(?:[\w/.-]+\s+){0,4}\d{1,3}%(?:\s|$))/u;
const PASS = /^\s*(?:[✓✔]|PASS\s|[.s]+\s*\[\s*\d+%\]|\S+::\S+\s+PASSED\b|\S+\.py\s+[.s]+\s*(?:\[\s*\d+%\])?$)/u;

// Only fold known boilerplate. A pipeline's final program may be an unrelated data consumer.
function family(command: string) {
  if (/[;&|\n]/u.test(command)) return "other";
  const script = command.trim().replace(/^(?:(?:pnpm|npm|yarn|bun|npx|uv|python3?)(?:\s+(?:exec|run|-m))?\s+)?(?:[./\w-]+\/)?/u, "");
  if (/^(?:vitest|jest|pytest|test)\b/u.test(script)) return "test";
  if (/^(?:tsc|typecheck)\b/u.test(script)) return "tsc";
  if (/^(?:rg|[ef]?grep)\b/u.test(script)) return "search";
  return /^git\s+(?:-C\s+\S+\s+)?(status|diff|log)\b/u.exec(script)?.[1] ?? "other";
}

function boundary(s: string, index: number) {
  return index > 0 && index < s.length && /[\udc00-\udfff]/u.test(s[index]!) ? index - 1 : index;
}

const first = (s: string, n: number) => s.slice(0, boundary(s, n));
const last = (s: string, n: number) => s.slice(boundary(s, Math.max(0, s.length - n)));

// A bounded rendering is independent of the complete raw capture. Continue collecting diagnostic
// lines and the tail even if the command has long since exhausted the archive budget.
class ShellPreview {
  readonly kind: string;
  #inline: string | undefined = "";
  #head = "";
  #tail = "";
  #failures = "";
  #failureLines = 0;
  #follow = 0;
  #lines = 0;
  #bytes = 0;
  #omitted = 0;
  #pending = "";
  #longHead = "";
  #longError = "";
  #cr = false;
  #progress = "";
  #passes = 0;
  #lastDiagnostic = "";
  #repeats = 0;
  #lastPath = "";
  #context = 0;
  #contextTail: string[] = [];

  constructor(command: string) { this.kind = family(command); }

  #emit(line: string, newline = true) {
    const text = newline ? line + "\n" : line;
    this.#lines++;
    this.#bytes += Buffer.byteLength(text);
    if (this.#inline !== undefined) {
      this.#inline = this.#inline.length + text.length <= MAX_INLINE && this.#bytes <= 44 * 1024 && this.#lines <= 1_600
        ? this.#inline + text : undefined;
    }
    if (this.#head.length < 6_000 && this.#lines <= 400) this.#head += first(text, 6_000 - this.#head.length);
    this.#tail = last(this.#tail + text, 4_500);
    const at = line.search(FAILURE);
    if (at >= 0) this.#follow = 3;
    if (this.#follow > 0) {
      this.#follow--;
      if (this.#failures.length < 3_000 && this.#failureLines++ < 100) {
        const from = Math.max(0, at - 120);
        this.#failures += first(line.slice(boundary(line, from)), Math.min(700, 3_000 - this.#failures.length)) + "\n";
      }
    }
  }

  #flush() {
    if (this.#progress) {
      this.#emit(this.#progress);
      this.#progress = "";
    }
    if (this.#passes) {
      this.#emit(`[${this.#passes} passing test lines folded]`);
      this.#passes = 0;
    }
    if (this.#repeats) {
      this.#emit(`[previous diagnostic repeated ${this.#repeats} more times]`);
      this.#repeats = 0;
    }
    if (this.#context > 4) this.#emit(`[… ${this.#context - 4} unchanged lines …]`);
    for (const line of this.#contextTail) this.#emit(line);
    this.#contextTail.length = this.#context = 0;
  }

  #line(newline: boolean, rewrite = false) {
    const line = stripVTControlCharacters(this.#longHead
      ? [this.#longHead, this.#longError, this.#pending].filter(Boolean).join(" … ") : this.#pending);
    this.#pending = this.#longHead = this.#longError = "";
    const failed = FAILURE.test(line);
    if (!failed && (PROGRESS.test(line) || (rewrite && /\d%|\d\/\d/u.test(line)))) {
      if (this.#progress) this.#omitted++;
      this.#progress = line;
      return;
    }
    if (!failed && this.kind === "test" && PASS.test(line)) {
      this.#passes++;
      this.#omitted++;
      return;
    }
    if (this.kind === "tsc" && line === this.#lastDiagnostic && line) {
      this.#repeats++;
      this.#omitted++;
      return;
    }
    if (this.kind === "diff" && line.startsWith(" ") && !failed) {
      if (++this.#context <= 2) this.#emit(line);
      else {
        this.#contextTail.push(line);
        if (this.#contextTail.length > 2) { this.#contextTail.shift(); this.#omitted++; }
      }
      return;
    }
    this.#flush();
    this.#lastDiagnostic = /\bTS\d{3,6}\b/u.test(line) ? line : "";
    if (!failed) {
      if (this.kind === "status" && /^\s*\(use "git (?:add|restore|reset|checkout|commit|push)\b/u.test(line)) {
        this.#omitted++;
        return;
      }
      if (this.kind === "log" && (!line || /^Date:\s/u.test(line))) {
        if (line) this.#emit(line.replace(/^Date:\s+/u, "Date: "), newline);
        else this.#omitted++;
        return;
      }
      if (this.kind === "tsc" && /^(?:\[[^\]]+\]\s*)?(?:Starting compilation in watch mode|File change detected\. Starting incremental compilation)/u.test(line)) {
        this.#omitted++;
        return;
      }
      if (this.kind === "search") {
        const match = /^((?:[A-Za-z]:)?[^:]+):(\d+:.*)$/u.exec(line);
        if (match) {
          const path = match[1]!;
          this.#emit(this.#lastPath === path ? "  " + match[2] : line, newline);
          this.#lastPath = path;
          return;
        }
      }
    }
    this.#lastPath = "";
    this.#emit(line, newline);
  }

  push(text: string) {
    for (let start = 0; start < text.length;) {
      if (this.#cr) {
        this.#cr = false;
        if (text[start] === "\n") {
          this.#line(true);
          start++;
          continue;
        }
        this.#line(true, true);
      }
      let end = start;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++;
      this.#pending += text.slice(start, end);
      if (this.#longHead || this.#pending.length > MAX_INLINE) {
        const s = this.#pending;
        this.#inline = undefined;
        this.#longHead ||= first(s, 6_000);
        if (!this.#longError) {
          const at = s.search(FAILURE);
          if (at >= 0 && at < s.length - 700) {
            this.#longError = first(s.slice(boundary(s, Math.max(0, at - 120))), 700);
          }
        }
        this.#pending = last(s, 4_500);
      }
      if (end === text.length) break;
      if (text[end] === "\r") this.#cr = true;
      else this.#line(true);
      start = end + 1;
    }
  }

  finish(exitCode: number | undefined, partial = false) {
    if (this.#pending) this.#line(false);
    this.#flush();
    const truncated = partial || this.#inline === undefined || this.#omitted > 0;
    const tail = this.#tail.split("\n").slice(-400).join("\n");
    const preview = this.#inline ?? [
      this.#head, "[… output truncated …]", this.#failures ? "[diagnostic excerpts]\n" + this.#failures : "", tail,
    ].filter(Boolean).join("\n");
    const note = partial ? " · partial capture, output incomplete"
      : truncated ? " · condensed output, some lines or text omitted" : "";
    const prefix = truncated || exitCode !== 0 ? `[exit=${exitCode ?? "unknown"}${note}]\n` : "";
    return { output: prefix + preview, truncated };
  }
}

export function normalizeShellOutput(command: string, raw: string, exitCode: number) {
  const preview = new ShellPreview(command);
  preview.push(raw);
  return preview.finish(exitCode);
}

export interface ShellCapture {
  raw: string;
  bytes: number;
  lines: number;
  exitCode: number;
  partial: boolean;
}

// pi.tool passes the same invocation context to execute and afterTool. The capture lives outside
// ToolExecutionResult, pi.live and task memos, so neither failed hooks nor restarts expose it.
const captures = new WeakMap<Context, Map<number, () => ShellCapture>>();
let inFlight = 0;

export function takeShellCapture(ctx: Context, taskId: number) {
  const consume = captures.get(ctx)?.get(taskId);
  return consume?.();
}

function offer(ctx: Context, taskId: number, value: ShellCapture) {
  if (ctx.abortSignal?.aborted) return;
  takeShellCapture(ctx, taskId);
  const tasks = captures.get(ctx) ?? new Map<number, () => ShellCapture>();
  captures.set(ctx, tasks);
  const held = value.partial ? 0 : value.bytes;
  inFlight += held;
  const release = () => {
    inFlight -= held;
    tasks.delete(taskId);
    ctx.abortSignal?.removeEventListener("abort", release);
    clearTimeout(timer);
  };
  const timer = setTimeout(release, 30_000).unref();
  ctx.abortSignal?.addEventListener("abort", release, { once: true });
  tasks.set(taskId, () => { release(); return value; });
}

class Capture {
  #data = Buffer.alloc(4_096);
  #bytes = 0;
  #held = 0;
  #newlines = 0;
  #terminated = true;
  #partial = false;
  preview: ShellPreview;
  constructor(command: string) { this.preview = new ShellPreview(command); }

  cancel = () => {
    this.release();
    this.#data = Buffer.alloc(0);
    this.#partial = true;
    this.preview = new ShellPreview("");
  };

  append(text: string, skipped?: ShellOutputSkip) {
    if (skipped?.bytes) {
      this.#partial = true;
      this.#bytes += skipped.bytes;
      this.#newlines += skipped.newlines;
      this.#terminated = skipped.endsWithNewline;
      this.preview.push("\n[… bytes omitted by execution environment …]\n");
    }
    if (text) {
      this.#terminated = text.endsWith("\n");
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) this.#newlines++;
    }
    const start = this.#bytes;
    const length = Buffer.byteLength(text);
    this.#bytes += length;
    if (this.#bytes > MAX_CAPTURE || inFlight + length > MAX_IN_FLIGHT) this.#partial = true;
    if (this.#partial) {
      if (this.#data.length) {
        this.release();
        this.#data = Buffer.alloc(0);
      }
    } else {
      this.#held += length;
      inFlight += length;
      if (this.#bytes > this.#data.length) {
        const grown = Buffer.alloc(Math.max(this.#bytes, Math.min(MAX_CAPTURE, 2 * this.#data.length)));
        this.#data.copy(grown, 0, 0, start);
        this.#data = grown;
      }
      this.#data.write(text, start);
    }
    this.preview.push(text);
  }

  release() {
    inFlight -= this.#held;
    this.#held = 0;
  }

  finish(exitCode: number): ShellCapture {
    return {
      raw: this.#partial ? "" : this.#data.toString("utf8", 0, this.#bytes),
      bytes: this.#bytes, lines: this.#newlines + Number(!this.#terminated), exitCode, partial: this.#partial,
    };
  }
}

function commands(name: "bash" | "powershell", command: string) {
  if (name === "bash") return [command];
  const script = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n" + command;
  return ["pwsh", "powershell"].map(program =>
    [program, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]);
}

export function createKuloShellTool(name: "bash" | "powershell") {
  const { parameters } = name === "bash" ? createBashTool() : createPowerShellTool();
  return defineTool({
    name, parameters, replay: "unsafe",
    description: `Execute a ${name} command in the working directory. Returns combined stdout and stderr, with large outputs condensed. Optional timeout in seconds.`,
    structuredOutputSchema: {
      type: "object", required: ["output", "truncated", "exitCode"],
      properties: { output: { type: "string" }, truncated: { type: "boolean" }, exitCode: { type: "number" } },
    },
    async execute({ command, timeout }, api, ctx): Promise<ToolExecutionResult> {
      if (!api.env) throw new Error("No execution environment is configured");
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1_000 > 2_147_483_647)) {
        throw new Error("Invalid shell timeout");
      }
      const forms = commands(name, command);
      for (const form of forms) {
        const capture = new Capture(command);
        // Neither spill nor window is supplied. Forwarding api.outputWindow would allow the
        // remote daemon to drop data. Forwarding unfiltered chunks to api.output persists them.
        let result;
        ctx.abortSignal?.throwIfAborted();
        ctx.abortSignal?.addEventListener("abort", capture.cancel, { once: true });
        try {
          result = await api.env.exec(form, {
            cwd: api.env.cwd, inheritEnv: true, timeout,
            onOutput: (text, _ctx, info) => {
              if (!ctx.abortSignal?.aborted) capture.append(text, info?.skipped);
            },
          }, ctx);
          ctx.abortSignal?.throwIfAborted();
        } finally {
          ctx.abortSignal?.removeEventListener("abort", capture.cancel);
          capture.release();
        }
        if (!result.ok) {
          const { code, message } = result.error;
          if (code === "spawn_error" && form !== forms.at(-1)) continue;
          const preview = capture.preview.finish(undefined, true);
          return {
            isError: true, output: [{ type: "text", text: preview.output }],
            diagnostics: [{ code, severity: "error", message: code === "timeout" ? `Command timed out after ${timeout} seconds` : message }],
          };
        }
        const { exitCode } = result.value;
        if (!Number.isSafeInteger(exitCode)) throw new Error("No valid exit code received from execution environment");
        const full = capture.finish(exitCode);
        const preview = capture.preview.finish(exitCode, full.partial);
        offer(ctx, api.taskId, full);
        return {
          output: [{ type: "text", text: preview.output }],
          structuredOutput: { ...preview, exitCode },
          ...(exitCode || full.partial ? { isError: true } : {}),
          diagnostics: [
            ...(exitCode ? [{ severity: "error" as const, code: "exit_code", message: `Command exited with code ${exitCode}` }] : []),
            ...(full.partial ? [{ severity: "error" as const, code: "incomplete_output", message: "Full output could not be captured." }] : []),
          ],
        };
      }
      throw new Error("No shell command to run");
    },
  });
}

export function createKuloCodingTools(options?: ReadToolOptions) {
  return defineExtension({
    name: "coding-tools",
    tools: [createReadTool(options), createWriteTool(), createEditTool(), createKuloShellTool("bash")],
  });
}
