import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as P from "@kulo/protocol";
import type { ExternalDriverContext } from "./external-agent-drivers.js";
import { verifiedMcpRequest } from "./main-brain-permission-policy.js";
import { TASK_MCP_SERVER_NAME, type LoopbackMcpServer } from "./loopback-mcp-server.js";
import { isTermState as isTerm } from "./external-agent-persist.js";

type Answer = Extract<P.ExternalAgentRequest, { operation: "answer" }>;
type ResolveAnswer = (value: P.ExternalAgentAnswer[] | undefined) => void;
export interface LiveInputs {
  perms: Map<string, { operationHash: string; readCurrent?: () => boolean; choices: Set<string>; resolve: (v: string) => void }>;
  questions: Map<string, ResolveAnswer>;
}

// A shortcut can only refer to an existing, unaliased document immediately under the
// execution root. Verify the same filesystem object again just before selecting the ACP option.
function readIdentity(root: string | undefined, file: string | undefined) {
  if (!root || !file || !path.isAbsolute(root)) return;
  const name = path.basename(file);
  if (!/^(README\.md|CHANGELOG\.md|LICENSE(?:\.md)?)$/i.test(name) || (file !== name && file !== path.join(root, name))) return;
  try {
    const full = path.join(root, name);
    const stat = fs.lstatSync(full, { bigint: true });
    if (!fs.lstatSync(root).isDirectory() || !stat.isFile() || stat.nlink !== 1n || fs.realpathSync(full) !== path.join(fs.realpathSync(root), name)) return;
    return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(":");
  } catch {
    return undefined; // An unreadable or missing target requires in-app review.
  }
}

export function inputHandlers(
  live: LiveInputs, run: P.ExternalAgentRun, assertWorkspace: (() => void) | undefined,
  redact: (v: string) => string, event: (type: "state" | "permission", text: string) => void,
  executionRoot?: string, mcp?: LoopbackMcpServer,
): Pick<ExternalDriverContext, "permission" | "clarification"> {
  return {
    permission: async (id, title, choices, _toolName, detail) => {
      if (isTerm(run.state)) throw new Error("Permission scope expired");
      assertWorkspace?.();
      if (live.perms.has(id)) throw new Error("Duplicate permission");
      if (run.kind === "antigravity" && mcp?.server.name === TASK_MCP_SERVER_NAME) {
        const call = verifiedMcpRequest(TASK_MCP_SERVER_NAME, title, choices, _toolName, detail);
        if (call && (mcp.localCorrection(call.name, call.args) || mcp.grantedTaskCall(call.name, call.args))) return call.id;
      }
      return new Promise<string>((resolve) => {
        const file = detail?.verifiedReadPath, identity = readIdentity(executionRoot, file);
        const readCurrent = identity ? () => readIdentity(executionRoot, file) === identity : undefined;
        const operationHash = createHash("sha256").update(JSON.stringify([randomUUID(), run.id, id, title, choices, _toolName, detail, identity])).digest("hex");
        live.perms.set(id, { operationHash, readCurrent, choices: new Set(choices.map((c) => c.id)), resolve });
        Object.assign(run, { state: "waiting", phase: "waiting_permission" });
        const permChoices = choices.map((c) => ({
          id: c.id, label: redact(c.label).slice(0, 500),
          ...(c.kind ? { kind: c.kind.slice(0, 64) } : {}),
        }));
        const locs = detail?.locations?.map((p) => p.slice(0, 4096)).filter(Boolean).slice(0, 16);
        const rawIn = detail?.rawInput && typeof detail.rawInput === "object" ? detail.rawInput as Record<string, unknown> : undefined;
        const rawCmd = typeof rawIn?.command === "string" ? rawIn.command : typeof rawIn?.cmd === "string" ? rawIn.cmd
          : typeof rawIn?.commandLine === "string" ? rawIn.commandLine : typeof rawIn?.CommandLine === "string" ? rawIn.CommandLine
            : typeof rawIn?.script === "string" ? rawIn.script
              : Array.isArray(rawIn?.argv) ? rawIn.argv.filter((x): x is string => typeof x === "string").join(" ") : undefined;
        const redactedCmd = rawCmd?.trim() ? redact(rawCmd.trim()) : undefined;
        const redactedTitle = redact(title);
        const commandTruncated = redactedCmd !== undefined
          ? redactedCmd.length > P.EXTERNAL_PERMISSION_COMMAND_MAX_CHARS
          : redactedTitle.length > 4000;
        const cmd = redactedCmd ? redactedCmd.slice(0, P.EXTERNAL_PERMISSION_COMMAND_MAX_CHARS) : undefined;
        run.permissions.push({
          id, operationHash, title: redactedTitle.slice(0, 4000), choices: permChoices,
          ...(identity && file && redact(file) === file && { verifiedReadPath: file }),
          ...(detail?.toolKind ? { toolKind: detail.toolKind.slice(0, 64) } : {}),
          ...(locs?.length ? { locations: locs } : {}),
          ...(cmd ? { command: cmd } : {}),
          ...(commandTruncated ? { commandTruncated: true } : {}),
        });
        event("permission", title);
      });
    },
    clarification: async (request) => {
      if (isTerm(run.state) || live.questions.has(request.id) || live.questions.size >= 8
        || run.clarifications?.some((q) => q.requestId === request.requestId)) throw new Error("Input request expired");
      assertWorkspace?.();
      const copy = structuredClone(request);
      for (const q of copy.questions) {
        q.header = redact(q.header);
        q.question = redact(q.question);
        for (const o of q.options) {
          o.label = redact(o.label);
          o.description = redact(o.description);
        }
      }
      return new Promise((resolve) => {
        live.questions.set(request.id, resolve);
        (run.clarifications ??= []).push(copy);
        run.state = "waiting";
        event("state", "Waiting for user input");
      });
    },
  };
}

export function answerInput(live: LiveInputs | undefined, run: P.ExternalAgentRun, msg: Answer) {
  const pending = run.clarifications?.find((q) => q.id === msg.clarificationId);
  const resolve = live?.questions.get(msg.clarificationId);
  if (!live || !pending || !resolve || run.state !== "waiting") throw new Error("Input request expired");
  if (!msg.cancel && !P.validClarificationAnswers(pending, msg.answers)) throw new Error("Invalid clarification answers");
  live.questions.delete(pending.id);
  run.clarifications = run.clarifications!.filter((q) => q !== pending);
  if (!run.clarifications.length) delete run.clarifications;
  if (!run.permissions.length && !run.clarifications) Object.assign(run, { state: "running", phase: "investigating" });
  resolve(msg.cancel ? undefined : structuredClone(msg.answers));
}
