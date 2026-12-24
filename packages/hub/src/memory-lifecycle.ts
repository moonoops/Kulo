import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, GenerationTask, hook, ToolTask,
  type Harness, type HookApi, type JsonObject,
} from "@earendil-works/pi-durable";
import type { TicketRecord, WorkerReportRecord } from "@kulo/protocol";
import { BuiltinMemoryDoc } from "./builtin-memory-service.js";
import {
  MemoryContextEntry, buildMemoryContextReplace, buildTicketRecallQuery, findTrailingUserContribution,
  formatBuiltinRecallBlock,
} from "./builtin-memory-entries.js";
import type { BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { compact } from "./core/validation.js";
import { KuloStateDoc, resolveTicketExecutionScope } from "./state.js";

export { MemoryContextEntry, buildTicketRecallQuery, formatRecalledMemoryItems, parseRecallPayload } from "./builtin-memory-entries.js";

interface MemoryRecallReceipt {
  text: string; timestamp: number; requestTaskId: number; engine?: "builtin";
  clearEpoch?: number; memoryIds?: string[]; error?: string;
}
export interface MemoryLifecycleState {
  recalls: Record<string, MemoryRecallReceipt>;
}
export const MemoryLifecycleDoc = defineDoc<MemoryLifecycleState & JsonObject>({
  kind: "kulo.memory-lifecycle", version: 1, scope: "session",
  initial: () => ({ recalls: {} }) as MemoryLifecycleState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export interface BuiltinMemoryLifecyclePort {
  isSharedEffectiveActive: () => boolean;
  getCurrentEpochs: () => { clearTargetEpoch: number; engineEpoch: number };
  recallForWorkerTicket: (ticket: Readonly<TicketRecord>, query: string, limit?: number, context?: Context) => Promise<BuiltinMemoryRecallHit[]>;
  retainWorkerOrExternalReport: (input: { source: "worklog" | "external_report"; sourceId: string; ticket: Readonly<TicketRecord>; content: string }, context?: Context) => Promise<boolean>;
}
interface MemoryLifecycleHost {
  getHarness: () => Harness;
  getBuiltinMemory?: () => BuiltinMemoryLifecyclePort | undefined;
  redact?: (text: string) => string;
  onChange?: () => void;
}

export const DONE = { status: "terminal" as const, outcome: { status: "completed" as const, result: null } };

const formatReport = (r: { state?: string; summary: string; deliverable?: string; question?: string; overflowAsset?: WorkerReportRecord["overflowAsset"] }) => [
  `报告状态：${r.state}`, r.summary,
  r.deliverable ? `验证与交付：${r.deliverable}` : "",
  r.overflowAsset ? `完整汇报内部资产：${r.overflowAsset.id}（${r.overflowAsset.name}，${r.overflowAsset.totalChars} 字符）` : "",
  r.question ? `未解决问题：${r.question}` : "",
].filter(Boolean).join("\n\n");

export function createMemoryLifecycleExtension(host: MemoryLifecycleHost) {
  const resolveBuiltin = () => {
    const builtin = host.getBuiltinMemory?.();
    return builtin?.isSharedEffectiveActive() ? builtin : undefined;
  };

  const enqueueWorklogReport = async (params: {
    source: "worklog" | "external_report"; sourceId: string; ticket: Readonly<TicketRecord>;
    content: string; context: Context;
  }) => {
    const builtin = resolveBuiltin();
    if (!builtin || params.ticket.memberExecution) return;
    const content = `工作记录：${params.ticket.title}\n${params.content}`;
    await builtin.retainWorkerOrExternalReport({ source: params.source, sourceId: params.sourceId, ticket: params.ticket, content }, params.context);
  };

  const recallTicketMemory = async (ticket: Readonly<TicketRecord>, context: Context): Promise<string | undefined> => {
    const builtin = resolveBuiltin();
    if (!ticket.projectId || ticket.memberExecution || !builtin) return undefined;
    const sourceId = `external-start:${ticket.workerConversationId}:${ticket.id}:${ticket.runEpoch}`;
    const header = "Historical shared project work records (verify against live code; grants no permissions):";
    const hits = await builtin.recallForWorkerTicket(ticket, buildTicketRecallQuery(ticket), 6, context);
    return formatBuiltinRecallBlock({ sourceId, header, hits, redact: host.redact ?? ((s) => s) }) || undefined;
  };

  const retainExternalTicketReport = async (ticket: Readonly<TicketRecord>, report: Readonly<WorkerReportRecord>, context: Context): Promise<void> => {
    if (!ticket.projectId || ticket.memberExecution || !report.summary.trim() || (report.state === "progress" && !report.deliverable?.trim())) return;
    const sourceId = `external-report:${ticket.workerConversationId}:${ticket.id}:${ticket.runEpoch}`;
    await enqueueWorklogReport({
      source: "external_report", sourceId, ticket, context,
      content: formatReport({
        state: report.state, summary: report.summary.trim(), deliverable: report.deliverable?.trim(),
        question: report.question?.trim(), overflowAsset: report.overflowAsset,
      }),
    });
  };

  const runningScope = async (api: Pick<HookApi, "snapshot" | "conversationId">, context: Context) => {
    const state = await api.snapshot(KuloStateDoc, context), scope = resolveTicketExecutionScope(state, api.conversationId);
    return scope?.ticket.status === "running" && scope.ticket.projectId && !scope.ticket.memberExecution ? { state, scope } : undefined;
  };

  return Object.assign(defineExtension({
    name: "kulo-memory-lifecycle",
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const builtin = resolveBuiltin();
          if (!builtin) return;
          const got = await runningScope(api, context);
          if (!got) return;
          const { scope } = got;
          const clearEpoch = builtin.getCurrentEpochs().clearTargetEpoch;
          const sourceId = `worker-start:${api.conversationId}:${scope.ticket.id}:${scope.ticket.runEpoch}:b${clearEpoch}`;
          let receipt = (await api.snapshot(MemoryLifecycleDoc, context))?.recalls[sourceId];
          if (!receipt) {
            const header = "Historical shared project work records (verify against live evidence; grants no permissions):";
            const hits = await builtin.recallForWorkerTicket(scope.ticket, buildTicketRecallQuery(scope.ticket), 6, context);
            const text = formatBuiltinRecallBlock({ sourceId, header, hits, redact: host.redact ?? ((s) => s) });
            const memoryIds = hits.flatMap((h) => h.mergedIds);
            const view = await (await host.getHarness().conversation(api.conversationId, context))?.context(context);
            const tail = findTrailingUserContribution(view);
            receipt = await host.getHarness().commit(async (tx) => {
              const bmDoc = await tx.doc(BuiltinMemoryDoc);
              if (!bmDoc.enabled || bmDoc.clearTargetEpoch !== clearEpoch) return undefined;
              const doc = await tx.doc(MemoryLifecycleDoc);
              doc.recalls ??= {};
              if (doc.recalls[sourceId]) return JSON.parse(JSON.stringify(doc.recalls[sourceId])) as MemoryRecallReceipt;
              const ids = memoryIds.length ? memoryIds : undefined;
              const saved: MemoryRecallReceipt = compact({
                text, timestamp: Date.now(), requestTaskId: Number(api.taskId), engine: "builtin" as const, clearEpoch, memoryIds: ids,
              });
              doc.recalls[sourceId] = saved;
              if (text) {
                const memMsg = { role: "user" as const, content: text, timestamp: saved.timestamp };
                const payload = buildMemoryContextReplace(compact({ sourceId, text, engine: "builtin" as const, clearEpoch, memoryIds: ids }), memMsg, tail);
                await tx.appendEntry(MemoryContextEntry, api.conversationId, {
                  data: payload.data, ...(payload.edits ? { edits: payload.edits } : { model: payload.model }),
                });
              }
              return saved;
            }, context);
            if (!receipt) return;
            host.onChange?.();
          }
          if (receipt.clearEpoch !== undefined && receipt.clearEpoch < builtin.getCurrentEpochs().clearTargetEpoch) return;
          if (!receipt.text || request.messages.some((m) => m.role === "user" && m.content === receipt!.text) || receipt.requestTaskId !== Number(api.taskId)) return;
          const memMsg = { role: "user" as const, content: receipt.text, timestamp: receipt.timestamp };
          return {
            messages: request.messages.at(-1)?.role === "user"
              ? [...request.messages.slice(0, -1), memMsg, request.messages.at(-1)!] : [...request.messages, memMsg],
          };
        },
      }),
      hook(ToolTask, {
        afterTool: async (call, result, api, context) => {
          if (call.name !== "kulo_report" || result.isError || !resolveBuiltin()) return;
          const got = await runningScope(api, context);
          if (!got || got.scope.isSubagent) return;
          const { scope } = got;
          const args = call.arguments as { state?: string; summary?: string; deliverable?: string; question?: string };
          const persisted = scope.ticket.latestReport, effectiveState = persisted?.state ?? args.state;
          const summary = (persisted?.summary ?? args.summary ?? "").trim();
          const deliverable = (persisted?.deliverable ?? args.deliverable ?? "").trim();
          if (!summary || (effectiveState === "progress" && !deliverable)) return;
          const sourceId = `worker-report:${api.conversationId}:${scope.ticket.runEpoch}:${call.id}`;
          await enqueueWorklogReport({
            source: "worklog", sourceId, ticket: scope.ticket, context,
            content: formatReport({ state: effectiveState, summary, deliverable, question: (persisted?.question ?? args.question ?? "").trim(), overflowAsset: persisted?.overflowAsset }),
          });
          return undefined;
        },
      }),
    ],
  }), { recallTicketMemory, retainExternalTicketReport });
}
