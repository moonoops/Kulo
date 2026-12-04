import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  GenerationTask,
  LiveDoc,
  defineExtension,
  hook,
  type ConversationId,
  type Harness,
  type HookApi,
} from "@earendil-works/pi-durable";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { KuloStateDoc, isOrchestratorConversation, resolveTicketExecutionScope } from "./state.js";
import { resolveRoleTurnBudget, type RunHealthRole } from "./run-health-policy.js";

export interface RunHealthExtensionOptions {
  getHarness?: () => Harness | undefined;
  resolveRole?: (
    conversationId: ConversationId,
    context: Context,
  ) => Promise<RunHealthRole | undefined> | RunHealthRole | undefined;
}

export interface RunHealthController {
  readonly extension: ReturnType<typeof defineExtension>;
  onTicketSettled(ticketId: string): Promise<void>;
  close(): void;
}

async function resolveConversationRole(
  options: RunHealthExtensionOptions,
  api: HookApi,
  context: Context,
): Promise<RunHealthRole | undefined> {
  if (options.resolveRole) return options.resolveRole(api.conversationId, context);
  const [state, settingsDoc] = await Promise.all([
    api.snapshot(KuloStateDoc, context),
    api.snapshot(SettingsAssistantDoc, context),
  ]);
  if (isActiveSettingsConversation(api.conversationId, settingsDoc)) return undefined;
  const scope = resolveTicketExecutionScope(state, api.conversationId);
  if (scope) return scope.isSubagent ? "subagent" : "worker";
  if (isOrchestratorConversation(api.conversationId, state)) return "orchestrator";
  return undefined;
}

function appendGuidanceToLastMessage(messages: readonly Message[], guidanceText: string): readonly Message[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const target = messages[i];
    if (!target || (target.role !== "user" && target.role !== "toolResult")) continue;
    const updated: Message =
      target.role === "user"
        ? typeof target.content === "string"
          ? { ...target, content: target.content ? `${target.content}\n\n${guidanceText}` : guidanceText }
          : { ...target, content: [...target.content, { type: "text", text: `\n\n${guidanceText}` }] }
        : { ...target, content: [...target.content, { type: "text", text: `\n\n${guidanceText}` }] };
    const next = [...messages];
    next[i] = updated;
    return next;
  }
  return messages;
}

/**
 * Minimal turn-ceiling guard: zero I/O on normal turns, injects a single concise wrap-up reminder
 * only during the final 2 turns before `maxTurns`.
 */
export function createRunHealthController(options: RunHealthExtensionOptions = {}): RunHealthController {
  let closed = false;
  const extension = defineExtension({
    name: "kulo-run-health",
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          if (closed || request.messages.length === 0) return undefined;
          // Fast-path: skip SQLite snapshots on normal short turns (< 10 tool messages in current turn).
          let recentToolResults = 0;
          for (let i = request.messages.length - 1; i >= 0; i -= 1) {
            const role = request.messages[i]?.role;
            if (role === "user") break;
            if (role === "toolResult") recentToolResults += 1;
          }
          if (recentToolResults < 10 && !options.resolveRole) return undefined;

          const [live, agentDoc] = await Promise.all([
            api.snapshot(LiveDoc, api.conversationId, context),
            api.snapshot(AgentDoc, api.conversationId, context),
          ]);
          const turns = live?.run?.turns ?? 0;
          const role = await resolveConversationRole(options, api, context);
          if (!role) return undefined;
          const budget = resolveRoleTurnBudget(role, agentDoc?.maxTurns);
          if (turns < budget.wrapUpTurn) return undefined;

          const guidance =
            role === "worker"
              ? `[KULO_RUN_HEALTH] Step limit approaching (${turns}/${budget.maxTurns}). Call kulo_report now with your verified findings and progress.`
              : `[KULO_RUN_HEALTH] Step limit approaching (${turns}/${budget.maxTurns}). Wrap up now with a concise answer or delegate remaining work via kulo_dispatch.`;
          return { messages: appendGuidanceToLastMessage(request.messages, guidance) };
        },
      }),
    ],
  });

  return {
    extension,
    async onTicketSettled() {},
    close() { closed = true; },
  };
}
