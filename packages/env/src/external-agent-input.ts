import * as P from "@kulo/protocol";
import type { ExternalDriverContext } from "./external-agent-drivers.js";
import { isTermState as isTerm } from "./external-agent-persist.js";

type Answer = Extract<P.ExternalAgentRequest, { operation: "answer" }>;
type ResolveAnswer = (value: P.ExternalAgentAnswer[] | undefined) => void;
export interface LiveInputs {
  perms: Map<string, { choices: Set<string>; resolve: (v: string) => void }>;
  questions: Map<string, ResolveAnswer>;
}

export function inputHandlers(
  live: LiveInputs, run: P.ExternalAgentRun, assertWorkspace: (() => void) | undefined,
  redact: (v: string) => string, event: (type: "state" | "permission", text: string) => void,
): Pick<ExternalDriverContext, "permission" | "clarification"> {
  return {
    permission: async (id, title, choices, _toolName, detail) => {
      if (isTerm(run.state)) throw new Error("Permission scope expired");
      assertWorkspace?.();
      if (live.perms.has(id)) throw new Error("Duplicate permission");
      return new Promise<string>((resolve) => {
        live.perms.set(id, { choices: new Set(choices.map((c) => c.id)), resolve });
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
          id, title: redactedTitle.slice(0, 4000), choices: permChoices,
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
