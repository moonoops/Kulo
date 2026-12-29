import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { AgentDoc, GenerationTask, LiveDoc, ToolTask, defineExtension, hook, type ConversationId, type Harness, type HookApi } from "@earendil-works/pi-durable";
import { appendRunawayGuidance, RunawayRuns } from "./model-runaway.js";
import { recordEmptyAnswer, recordRunFailure, repairInterruptedRun, tagFailureTask } from "./run-failure-stage.js";
import { resolveRoleTurnBudget, type RunHealthRole } from "./run-health-policy.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { KuloStateDoc, isOrchestratorConversation, resolveTicketExecutionScope } from "./state.js";

export interface RunHealthExtensionOptions {
  getHarness?: () => Harness | undefined;
  resolveRole?: (conversationId: ConversationId, context: Context) => Promise<RunHealthRole | undefined> | RunHealthRole | undefined;
}
export interface RunHealthController {
  readonly extension: ReturnType<typeof defineExtension>;
  isBatchSubcallBlocked: RunawayRuns["isBatchSubcallBlocked"];
  recordBatchSubcallTrajectory: RunawayRuns["recordBatchSubcallTrajectory"];
  onTicketSettled(ticketId: string): Promise<void>;
  close(): void;
}

async function resolveConversationRole(options: RunHealthExtensionOptions, api: HookApi, context: Context): Promise<RunHealthRole | undefined> {
  if (options.resolveRole) return options.resolveRole(api.conversationId, context);
  const [state, settingsDoc] = await Promise.all([api.snapshot(KuloStateDoc, context), api.snapshot(SettingsAssistantDoc, context)]);
  if (isActiveSettingsConversation(api.conversationId, settingsDoc)) return undefined;
  const scope = resolveTicketExecutionScope(state, api.conversationId);
  return scope ? (scope.isSubagent ? "subagent" : "worker") : isOrchestratorConversation(api.conversationId, state) ? "orchestrator" : undefined;
}

function appendGuidanceToLastMessage(messages: readonly Message[], guidanceText: string): readonly Message[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const target = messages[i];
    if (!target || (target.role !== "user" && target.role !== "toolResult")) continue;
    const next = [...messages];
    next[i] = target.role === "user" && typeof target.content === "string"
      ? { ...target, content: target.content ? `${target.content}\n\n${guidanceText}` : guidanceText }
      : { ...target, content: [...(target.content as Array<{ type: "text"; text: string }>), { type: "text" as const, text: `\n\n${guidanceText}` }] } as Message;
    return next;
  }
  return messages;
}

export function createRunHealthController(options: RunHealthExtensionOptions = {}): RunHealthController {
  let closed = false;
  const runs = new RunawayRuns();
  const emptyAnswers = new Map<ConversationId, number>();
  const extension = defineExtension({
    name: "kulo-run-health",
    hooks: [hook(ToolTask, {
      beforeTool: (call, api, ctx) => closed ? undefined : runs.beforeTool(call, api, ctx),
      afterTool: (_call, reply) => runs.afterTool(reply),
    }), hook(GenerationTask, {
      afterResponse: (message, api) => {
        tagFailureTask(message, api);
        if (message.stopReason === "stop" && !message.content.some(b => b.type === "text" && b.text.trim())) {
          emptyAnswers.set(api.conversationId, +api.taskId);
        }
      },
      onRunEnd: (end, api, ctx) => {
        const empty = emptyAnswers.get(api.conversationId) === end.taskId;
        if (empty) emptyAnswers.delete(api.conversationId);
        const h = !closed && options.getHarness?.();
        if (!h || (!empty && end.kind === "answered")) return;
        const notice = end.kind === "answered" ? recordEmptyAnswer(h, end, api, ctx) : recordRunFailure(h, end, api, ctx);
        return notice.catch(async () => {
          console.warn("[KuloChat] Could not record interruption details. Checking the settled attempt.");
          await repairInterruptedRun(h, api.conversationId, ctx).catch(() => {
            console.warn("[KuloChat] Failure notice deferred until the conversation reopens.");
          });
        });
      },
      afterTools: async (assistant, results, api, ctx) => {
        if (!closed) await runs.afterTools(assistant, results, api, ctx);
        return undefined;
      },
      afterRun: (_run, api) => { runs.finish(api.conversationId); return undefined; },
      beforeRequest: async (request, api, context) => {
        if (closed || !request.messages.length) return undefined;
        const reminder = await runs.takeReminder(api, context);
        const corrected = reminder ? { messages: appendRunawayGuidance(request.messages, reminder) } : undefined;
        let recentTools = 0;
        for (let i = request.messages.length - 1; i >= 0; i -= 1) {
          const role = request.messages[i]?.role;
          if (role === "user") break;
          if (role === "toolResult") recentTools += 1;
        }
        if (recentTools < 10 && !options.resolveRole) return corrected;
        const [live, agentDoc, role] = await Promise.all([
          api.snapshot(LiveDoc, api.conversationId, context),
          api.snapshot(AgentDoc, api.conversationId, context),
          resolveConversationRole(options, api, context),
        ]);
        if (!role) return corrected;
        const turns = live?.run?.turns ?? 0, budget = resolveRoleTurnBudget(role, agentDoc?.maxTurns);
        if (turns < budget.wrapUpTurn) return corrected;
        const tail = role === "worker"
          ? "Call kulo_report now with your verified findings and progress."
          : "Wrap up now with a concise answer or delegate remaining work via kulo_dispatch.";
        return { messages: appendGuidanceToLastMessage(corrected?.messages ?? request.messages, `[KULO_RUN_HEALTH] Step limit approaching (${turns}/${budget.maxTurns}). ${tail}`) };
      },
    })],
  });
  return {
    extension, isBatchSubcallBlocked: runs.isBatchSubcallBlocked.bind(runs),
    recordBatchSubcallTrajectory: runs.recordBatchSubcallTrajectory.bind(runs),
    async onTicketSettled() {},
    close() { closed = true; runs.clear(); emptyAnswers.clear(); },
  };
}
