import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, defineTask, GenerationTask, hook, ToolTask,
  type Harness, type HookApi, type JsonObject,
} from "@earendil-works/pi-durable";
import type { HindsightMemoryConfig, MemoryBank, TicketRecord, WorkerReportRecord } from "@kulo/protocol";
import { BuiltinMemoryDoc } from "./builtin-memory-service.js";
import {
  MemoryContextEntry, buildMemoryContextReplace, buildTicketRecallQuery, findTrailingUserContribution,
  formatBuiltinRecallBlock, formatRecalledMemoryItems, parseRecallPayload,
} from "./builtin-memory-entries.js";
import type { BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { compact } from "./core/validation.js";
import {
  HindsightAccessError, executeHindsightTool, getHindsightOperation, isSafeMemoryText,
  memoryDocumentId, memoryOperationId, resolveHindsightToken, retainHindsightDocument,
  type MemoryCallerContext,
} from "./hindsight.js";
import { PersonalityDoc, matchesForgottenTerm } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { isWorkerRelayCommitted } from "./scheduler-relay.js";
import { KuloStateDoc, resolveTicketExecutionScope } from "./state.js";
import { memoryCallerFromState } from "./tools-memory.js";
import { KuloWorkingMemoryDoc, isSuspiciousMemoryInstruction, type WorkingMemoryRecord } from "./working-memory.js";

export { MemoryContextEntry, buildTicketRecallQuery, formatRecalledMemoryItems, parseRecallPayload } from "./builtin-memory-entries.js";

export interface MemoryWorklogReceipt {
  sourceId: string; ticketId: string; projectId?: string; operationId: string; documentId: string; taskId?: number;
  status: "submitting" | "pending" | "processing" | "completed" | "failed" | "cancelled"; error?: string; updatedAt: number;
}
interface MemoryRecallReceipt {
  text: string; timestamp: number; requestTaskId: number; engine?: "hindsight" | "builtin";
  clearEpoch?: number; memoryIds?: string[]; error?: string;
}
export interface MemoryPrivateRetainReceipt {
  sourceId: string; recordId: string; conversationId: number; bucketId: string;
  operationId: string; documentId: string; title: string; content: string; timestamp: number; taskId?: number;
  status: "submitting" | "pending" | "processing" | "completed" | "failed" | "cancelled" | "revoked";
  revokedAt?: number; revocationReason?: string; remoteInvalidated?: boolean; error?: string; updatedAt: number;
}
export interface MemoryLifecycleState {
  worklogs: Record<string, MemoryWorklogReceipt>;
  recalls: Record<string, MemoryRecallReceipt>;
  privateRetains?: Record<string, MemoryPrivateRetainReceipt>;
}
export const MemoryLifecycleDoc = defineDoc<MemoryLifecycleState & JsonObject>({
  kind: "kulo.memory-lifecycle", version: 1, scope: "session",
  initial: () => ({ worklogs: {}, recalls: {}, privateRetains: {} }) as MemoryLifecycleState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});
export const MEMORY_PRIVATE_RETAIN_TASK_NAME = "kulo.memory-private-retain";

interface WorklogInput {
  sourceId: string; caller: Omit<MemoryCallerContext, "isValidTicket">; title: string; content: string;
  timestamp: number; operationId: string; connection: string; relayKey?: string;
}
interface PrivateRetainInput {
  sourceId: string; recordId: string; conversationId: number; title: string; content: string;
  timestamp: number; operationId: string; connection: string;
}
type RetainPhaseState = { phase: "submit"; attempts: number } | { phase: "poll"; polls?: number };

export interface BuiltinMemoryLifecyclePort {
  isSharedEffectiveActive: () => boolean;
  getCurrentEpochs: () => { clearTargetEpoch: number; engineEpoch: number };
  recallForWorkerTicket: (ticket: Readonly<TicketRecord>, query: string, limit?: number, context?: Context) => Promise<BuiltinMemoryRecallHit[]>;
  retainWorkerOrExternalReport: (input: { source: "worklog" | "external_report"; sourceId: string; ticket: Readonly<TicketRecord>; content: string }, context?: Context) => Promise<boolean>;
}
interface MemoryLifecycleHost {
  getHarness: () => Harness;
  getMemoryConfig: () => HindsightMemoryConfig;
  getBuiltinMemory?: () => BuiltinMemoryLifecyclePort | undefined;
  redact?: (text: string) => string;
  recallTimeoutMs?: number;
  onChange?: () => void;
}

export const DONE = { status: "terminal" as const, outcome: { status: "completed" as const, result: null } };

const connFingerprint = (c: HindsightMemoryConfig, role: "worker" | "router" = "worker"): string =>
  createHash("sha256").update(JSON.stringify([c.endpoint, c.endpoints, c.banks, c.accessMode ?? "kulo", role, resolveHindsightToken(c, role)])).digest("hex");
const workerCaller = (t: Readonly<TicketRecord>, convId: unknown, sourceId?: string): MemoryCallerContext => compact({
  role: "worker" as const, conversationId: String(convId), sourceId,
  ticketId: t.id, runEpoch: t.runEpoch, projectId: t.projectId, workerRole: t.role,
});

function pruneReceipts(state: MemoryLifecycleState): void {
  const prune = <T extends { updatedAt: number }>(m: Record<string, T> | undefined, ok: (v: T) => boolean) => {
    if (m) Object.entries(m).filter(([, v]) => ok(v)).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(256).forEach(([k]) => delete m[k]);
  };
  prune(state.worklogs, (v) => ["completed", "failed", "cancelled"].includes(v.status));
  prune(state.privateRetains, (v) => ["completed", "failed", "cancelled", "revoked"].includes(v.status) && (!v.revokedAt || Boolean(v.remoteInvalidated)));
}

const formatReport = (r: { state?: string; summary: string; deliverable?: string; question?: string; overflowAsset?: WorkerReportRecord["overflowAsset"] }) => [
  `报告状态：${r.state}`, r.summary,
  r.deliverable ? `验证与交付：${r.deliverable}` : "",
  r.overflowAsset ? `完整汇报内部资产：${r.overflowAsset.id}（${r.overflowAsset.name}，${r.overflowAsset.totalChars} 字符）` : "",
  r.question ? `未解决问题：${r.question}` : "",
].filter(Boolean).join("\n\n");

export function createMemoryLifecycleExtension(host: MemoryLifecycleHost) {
  type BaseReceipt = { status: string; error?: string; updatedAt: number; revokedAt?: number };

  const resolveSharedEngine = () => {
    const config = host.getMemoryConfig();
    if (config.enabled) return config.accessMode === "private-only" ? { kind: "none" as const, config } : { kind: "hindsight" as const, config };
    const builtin = host.getBuiltinMemory?.();
    return builtin?.isSharedEffectiveActive() ? { kind: "builtin" as const, config, builtin } : { kind: "none" as const, config };
  };

  const isPrivateRecordAuthorized = async (input: PrivateRetainInput, context: Context): Promise<{ authorized: boolean; reason?: string }> => {
    const h = host.getHarness();
    const [lifecycle, wmDoc, personalityDoc, state] = await Promise.all([
      h.snapshot(MemoryLifecycleDoc, context), h.snapshot(KuloWorkingMemoryDoc, context),
      h.snapshot(PersonalityDoc, context), h.snapshot(KuloStateDoc, context),
    ]);
    const rec = lifecycle?.privateRetains?.[input.sourceId];
    if (rec?.revokedAt || rec?.status === "revoked" || rec?.status === "cancelled") return { authorized: false, reason: "REVOKED" };
    const liveRec = (wmDoc?.buckets?.global ?? []).find((r) => r.id === input.recordId);
    if (!liveRec || liveRec.status !== "active") return { authorized: false, reason: "RECORD_INACTIVE" };
    const terms = forgottenForScope(personalityDoc, liveRec.provenance.projectId);
    if (terms.some(t => matchesForgottenTerm(input.content, t.term))) return { authorized: false, reason: "FORGOTTEN" };
    if (liveRec.provenance.topicId && (!state?.topics?.[liveRec.provenance.topicId] || state.topics[liveRec.provenance.topicId]!.deletedAt !== undefined)) {
      return { authorized: false, reason: "TOPIC_DELETED" };
    }
    return { authorized: true };
  };

  const setRec = (r: BaseReceipt, status: string, now: number, err?: string) => {
    r.status = status;
    r.updatedAt = now;
    if (err !== undefined) r.error = err;
    else delete r.error;
  };
  type CommitRt = { now: () => number; commit: (fn: (tx: any) => Promise<any>, ctx: Context) => Promise<any> };
  function createRetainTask<TInput extends { sourceId: string; title: string; content: string; timestamp: number; operationId: string; connection: string }>(spec: {
    name: string; bank: MemoryBank; role: "worker" | "router"; source: "worklog" | "document";
    getCaller: (input: TInput) => MemoryCallerContext;
    getReceipt: (doc: MemoryLifecycleState, sourceId: string) => BaseReceipt | undefined;
    isSubmitEnabled: (cfg: HindsightMemoryConfig) => boolean;
    checkAuth?: (input: TInput, ctx: Context) => Promise<{ authorized: boolean; reason?: string }>;
  }) {
    const commitReceipt = async (
      runtime: CommitRt, sourceId: string, context: Context,
      mutate: (r: BaseReceipt | undefined, doc: MemoryLifecycleState, now: number) => unknown, notify = true,
    ) => {
      await runtime.commit(async (tx) => mutate(spec.getReceipt(await tx.doc(MemoryLifecycleDoc), sourceId), await tx.doc(MemoryLifecycleDoc), runtime.now()), context);
      if (notify) host.onChange?.();
    };
    const cancel = (runtime: CommitRt, sourceId: string, cfg: HindsightMemoryConfig, context: Context) =>
      commitReceipt(runtime, sourceId, context, (r, _d, now) => {
        if (r) setRec(r, "cancelled", now, cfg.enabled ? "CONNECTION_CHANGED" : "DISABLED");
        return DONE;
      });

    return defineTask<TInput, RetainPhaseState, null>({
      name: spec.name, version: 1, initial: () => ({ phase: "submit", attempts: 0 }),
      phases: {
        submit: async (task, runtime, context) => {
          const config = host.getMemoryConfig(), { sourceId } = task.input;
          if (spec.checkAuth) {
            const auth = await spec.checkAuth(task.input, context);
            if (!auth.authorized) {
              await commitReceipt(runtime, sourceId, context, (r, _d, now) => {
                if (r) {
                  setRec(r, spec.source === "worklog" ? "cancelled" : "revoked", now, auth.reason ?? "REVOKED");
                  if (spec.source !== "worklog") r.revokedAt ??= now;
                }
                return DONE;
              });
              return;
            }
          }
          if (!spec.isSubmitEnabled(config) || connFingerprint(config, spec.role) !== task.input.connection) {
            await cancel(runtime, sourceId, config, context);
            return;
          }
          try {
            const receipt = await retainHindsightDocument({
              config, caller: spec.getCaller(task.input), bank: spec.bank, title: task.input.title,
              content: task.input.content, timestamp: task.input.timestamp, operationId: task.input.operationId,
              source: spec.source, signal: runtime.signal,
            });
            await commitReceipt(runtime, sourceId, context, (r, _d, now) => {
              if (r) setRec(r, receipt.status, now);
              return receipt.status === "completed" ? DONE : { status: "sleeping", until: now + 1500, checkpoint: { phase: "poll" } };
            });
          } catch (error) {
            if (!(error instanceof HindsightAccessError) || runtime.signal.aborted) throw error;
            const retry = error.diagnostic.retryable && task.state.checkpoint.attempts < 4;
            await commitReceipt(runtime, sourceId, context, (r, _d, now) => {
              if (r) setRec(r, retry ? "submitting" : "failed", now, error.diagnostic.code);
              return retry ? { status: "sleeping", until: now + 1000 * 2 ** task.state.checkpoint.attempts, checkpoint: { phase: "submit", attempts: task.state.checkpoint.attempts + 1 } } : DONE;
            });
          }
        },
        poll: async (task, runtime, context) => {
          const config = host.getMemoryConfig(), { sourceId } = task.input;
          const auth = spec.source !== "worklog" && spec.checkAuth ? await spec.checkAuth(task.input, context) : { authorized: true };
          if (!config.enabled || connFingerprint(config, spec.role) !== task.input.connection) {
            await cancel(runtime, sourceId, config, context);
            return;
          }
          const polls = task.state.checkpoint.polls ?? 0, nextDelay = Math.min(15_000, 2_000 * 2 ** Math.min(polls, 3));
          try {
            const receipt = await getHindsightOperation(config, spec.getCaller(task.input), spec.bank, task.input.operationId, runtime.signal);
            const terminal = ["completed", "failed", "cancelled", "not_found"].includes(receipt.status);
            const nextStatus = !auth.authorized ? "revoked" : receipt.status === "not_found" ? "failed" : receipt.status;
            const nextError = !auth.authorized ? (auth.reason ?? "REVOKED")
              : receipt.status === "failed" ? "UPSTREAM_OPERATION_FAILED" : receipt.status === "not_found" ? "OPERATION_NOT_FOUND" : undefined;
            let changed = false;
            await commitReceipt(runtime, sourceId, context, (r, doc, now) => {
              if (r && (r.status !== nextStatus || r.error !== nextError || terminal)) {
                setRec(r, nextStatus, now, nextError);
                changed = true;
              }
              if (terminal) pruneReceipts(doc);
              return terminal ? DONE : { status: "sleeping", until: now + nextDelay, checkpoint: { phase: "poll", polls: polls + 1 } };
            }, false);
            if (changed || terminal || spec.source !== "worklog") host.onChange?.();
          } catch (error) {
            if (!(error instanceof HindsightAccessError) || runtime.signal.aborted) throw error;
            let changed = false;
            await commitReceipt(runtime, sourceId, context, (r, _d, now) => {
              const nextStatus = error.diagnostic.retryable ? r?.status : "failed";
              if (r && (r.error !== error.diagnostic.code || r.status !== nextStatus)) {
                setRec(r, nextStatus ?? "failed", now, error.diagnostic.code);
                changed = true;
              }
              return error.diagnostic.retryable ? { status: "sleeping", until: now + 30_000, checkpoint: { phase: "poll", polls: polls + 1 } } : DONE;
            }, false);
            if (changed || !error.diagnostic.retryable || spec.source !== "worklog") host.onChange?.();
          }
        },
      },
      abort: async (task, runtime, context) => {
        await commitReceipt(runtime, task.input.sourceId, context, (r, _d, now) => {
          if (r) setRec(r, "cancelled", now, r.error);
          return { status: "terminal", outcome: { status: "aborted" } };
        });
      },
    });
  }

  const worklogTask = createRetainTask<WorklogInput>({
    name: "kulo.memory-worklog", bank: "shared", role: "worker", source: "worklog",
    getCaller: (i) => i.caller, getReceipt: (d, sid) => d.worklogs[sid],
    isSubmitEnabled: (c) => c.enabled && c.accessMode !== "private-only",
    checkAuth: async ({ relayKey, caller }, ctx) => {
      if (relayKey === undefined) return { authorized: true };
      const ticketId = caller.ticketId;
      const authorized = Boolean(ticketId && await host.getHarness().commit((tx) => isWorkerRelayCommitted(tx, ticketId, relayKey), ctx));
      return { authorized, reason: "RELAY_EXPIRED" };
    },
  });
  const privateRetainTask = createRetainTask<PrivateRetainInput>({
    name: MEMORY_PRIVATE_RETAIN_TASK_NAME, bank: "private", role: "router", source: "document",
    getCaller: (i) => ({ role: "router", conversationId: String(i.conversationId), sourceId: i.sourceId }),
    getReceipt: (d, sid) => d.privateRetains?.[sid], isSubmitEnabled: (c) => c.enabled,
    checkAuth: isPrivateRecordAuthorized,
  });

  const enqueueWorklogReport = async (params: {
    source: "worklog" | "external_report"; sourceId: string; ticket: Readonly<TicketRecord>;
    caller: Omit<MemoryCallerContext, "isValidTicket">; content: string; conversationId: unknown; context: Context;
  }) => {
    const engine = resolveSharedEngine(), title = `工作记录：${params.ticket.title}`;
    if (engine.kind === "none") return;
    if (engine.kind === "builtin") {
      const content = `${title}\n${params.content}`;
      await engine.builtin.retainWorkerOrExternalReport({ source: params.source, sourceId: params.sourceId, ticket: params.ticket, content }, params.context);
      return;
    }
    const operationId = memoryOperationId(params.sourceId), documentId = memoryDocumentId(params.caller, title);
    const relayKey = params.source === "external_report" ? params.ticket.finalRelay?.key : undefined;
    await host.getHarness().commit(async (tx) => {
      if (relayKey !== undefined && !await isWorkerRelayCommitted(tx, params.ticket.id, relayKey)) return;
      const doc = await tx.doc(MemoryLifecycleDoc);
      if (doc.worklogs[params.sourceId]) return;
      const timestamp = Date.now();
      const receipt: MemoryWorklogReceipt = compact({
        sourceId: params.sourceId, ticketId: params.ticket.id, projectId: params.ticket.projectId || undefined,
        operationId, documentId, status: "submitting" as const, updatedAt: timestamp,
      });
      doc.worklogs[params.sourceId] = receipt;
      if (!isSafeMemoryText(params.content) || !isSafeMemoryText(title)) {
        receipt.status = "failed";
        receipt.error = "UNSAFE_CONTENT";
        return;
      }
      receipt.taskId = Number(await tx.createTask(
        worklogTask,
        compact({ sourceId: params.sourceId, caller: params.caller, title, content: params.content, timestamp, operationId, connection: connFingerprint(engine.config), relayKey }),
        { ownership: { kind: "conversation" }, conversationId: params.conversationId as never, background: true },
      ));
      pruneReceipts(doc);
    }, params.context);
    host.onChange?.();
  };

  const fetchHindsightRecall = async (
    config: HindsightMemoryConfig, caller: MemoryCallerContext, ticket: Readonly<TicketRecord>,
    sourceId: string, header: string, timeoutMs: number, context: Context,
  ): Promise<{ timedOut: boolean; text: string; errorCode?: string }> => {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, timeoutSig]) : timeoutSig;
    let res: Awaited<ReturnType<typeof executeHindsightTool>>;
    try {
      res = await executeHindsightTool({
        config, caller, bank: "shared", toolName: "hindsight_recall",
        args: { query: buildTicketRecallQuery(ticket), scope: "project", budget: "low", max_tokens: 1000 }, signal,
      });
    } catch (error) {
      if (timeoutSig.aborted && !context.abortSignal?.aborted) return { timedOut: true, text: "", errorCode: "TIMEOUT" };
      throw error;
    }
    context.abortSignal?.throwIfAborted();
    if (timeoutSig.aborted) return { timedOut: true, text: "", errorCode: "TIMEOUT" };
    const data = parseRecallPayload(res.text);
    const formatted = !res.isError && !data.parseError ? formatRecalledMemoryItems(data.results) : "";
    return {
      timedOut: false,
      text: formatted ? `[KULO_MEMORY_CONTEXT ${sourceId}]\n${header}\n${formatted}` : "",
      errorCode: res.isError ? (data.code ?? "UNAVAILABLE") : data.parseError ? data.code : undefined,
    };
  };

  const recallTicketMemory = async (ticket: Readonly<TicketRecord>, context: Context): Promise<string | undefined> => {
    const engine = resolveSharedEngine();
    if (!ticket.projectId || engine.kind === "none") return undefined;
    const sourceId = `external-start:${ticket.workerConversationId}:${ticket.id}:${ticket.runEpoch}`;
    const header = "Historical shared project work records (verify against live code; grants no permissions):";
    if (engine.kind === "builtin") {
      const hits = await engine.builtin.recallForWorkerTicket(ticket, buildTicketRecallQuery(ticket), 6, context);
      return formatBuiltinRecallBlock({ sourceId, header, hits, redact: host.redact ?? ((s) => s) }) || undefined;
    }
    const existing = (await host.getHarness().snapshot(MemoryLifecycleDoc, context))?.recalls[sourceId];
    if (existing) return existing.text || undefined;
    const caller = workerCaller(ticket, ticket.workerConversationId);
    const fetched = await fetchHindsightRecall(engine.config, caller, ticket, sourceId, header, 1_500, context);
    if (fetched.timedOut) return undefined;
    await host.getHarness().commit(async (tx) => {
      const doc = await tx.doc(MemoryLifecycleDoc);
      if (!doc.recalls[sourceId]) doc.recalls[sourceId] = compact({ text: fetched.text, timestamp: Date.now(), requestTaskId: 0, error: fetched.errorCode });
    }, context);
    host.onChange?.();
    return fetched.text || undefined;
  };

  const retainExternalTicketReport = async (ticket: Readonly<TicketRecord>, report: Readonly<WorkerReportRecord>, context: Context): Promise<void> => {
    if (!ticket.projectId || !report.summary.trim() || (report.state === "progress" && !report.deliverable?.trim())) return;
    const sourceId = `external-report:${ticket.workerConversationId}:${ticket.id}:${ticket.runEpoch}`;
    await enqueueWorklogReport({
      source: "external_report", sourceId, ticket, conversationId: ticket.workerConversationId, context,
      caller: workerCaller(ticket, ticket.workerConversationId, sourceId),
      content: formatReport({
        state: report.state, summary: report.summary.trim(), deliverable: report.deliverable?.trim(),
        question: report.question?.trim(), overflowAsset: report.overflowAsset,
      }),
    });
  };

  const retainGlobalWorkingMemoryRecords = async (records: readonly WorkingMemoryRecord[], context: Context = BACKGROUND_CONTEXT): Promise<number> => {
    const config = host.getMemoryConfig();
    if (!config.enabled) return 0;
    const eligible = records.filter((r) => r.status === "active" && r.bucketId === "global" && r.evidenceLevel === "user_decision"
      && (r.category === "decision" || r.category === "fact") && isSafeMemoryText(r.summary) && !isSuspiciousMemoryInstruction(r.summary));
    if (!eligible.length) return 0;
    const routerConn = connFingerprint(config, "router");
    let enqueued = 0;
    await host.getHarness().commit(async (tx) => {
      const doc = await tx.doc(MemoryLifecycleDoc);
      doc.privateRetains ??= {};
      for (const rec of eligible) {
        const sourceId = `wm-private:${rec.id}:${rec.fingerprint}`;
        if (doc.privateRetains[sourceId]) continue;
        const title = `长期偏好与决定（${rec.date}）`, content = `[${rec.category}] ${rec.summary}`;
        const operationId = memoryOperationId(sourceId), timestamp = rec.updatedAt || Date.now();
        const documentId = memoryDocumentId({ role: "router", conversationId: String(rec.provenance.conversationId), sourceId }, title);
        const receipt: MemoryPrivateRetainReceipt = {
          sourceId, recordId: rec.id, conversationId: rec.provenance.conversationId, bucketId: rec.bucketId,
          operationId, documentId, title, content, timestamp, status: "submitting", updatedAt: Date.now(),
        };
        doc.privateRetains[sourceId] = receipt;
        receipt.taskId = Number(await tx.createTask(
          privateRetainTask,
          { sourceId, recordId: rec.id, conversationId: rec.provenance.conversationId, title, content, timestamp, operationId, connection: routerConn },
          { ownership: { kind: "conversation" }, conversationId: rec.provenance.conversationId as never, background: true },
        ));
        enqueued += 1;
      }
      if (enqueued > 0) pruneReceipts(doc);
    }, context);
    if (enqueued > 0) host.onChange?.();
    return enqueued;
  };

  const revokePrivateRetainsForTerm = async (term: string, reason: string | undefined, context: Context = BACKGROUND_CONTEXT, projectId?: string | null): Promise<number> => {
    let revoked = 0;
    await host.getHarness().commit(async (tx) => {
      const retains = (await tx.doc(MemoryLifecycleDoc)).privateRetains;
      if (!retains) return;
      const state = projectId === undefined ? undefined : await tx.doc(KuloStateDoc);
      const now = Date.now();
      for (const r of Object.values(retains)) {
        const topic = state?.conversationToTopic?.[String(r.conversationId)];
        if (projectId !== undefined && (topic ? state?.topics?.[topic]?.projectId ?? null : null) !== projectId) continue;
        if ((!matchesForgottenTerm(r.content, term) && !matchesForgottenTerm(r.title, term)) || (r.status === "revoked" && r.revokedAt)) continue;
        r.status = "revoked";
        r.revokedAt = now;
        r.updatedAt = now;
        if (reason) r.revocationReason = reason;
        revoked += 1;
      }
    }, context);
    if (revoked > 0) host.onChange?.();
    return revoked;
  };

  const runningScope = async (api: Pick<HookApi, "snapshot" | "conversationId">, context: Context) => {
    const state = await api.snapshot(KuloStateDoc, context), scope = resolveTicketExecutionScope(state, api.conversationId);
    return scope?.ticket.status === "running" && scope.ticket.projectId ? { state, scope } : undefined;
  };

    return Object.assign(defineExtension({
    name: "kulo-memory-lifecycle", tasks: [worklogTask, privateRetainTask],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const engine = resolveSharedEngine();
          if (engine.kind === "none") return;
          const got = await runningScope(api, context);
          if (!got) return;
          const { state, scope } = got;
          const useBuiltin = engine.kind === "builtin";
          const clearEpoch = useBuiltin ? engine.builtin.getCurrentEpochs().clearTargetEpoch : undefined;
          const sourceId = `worker-start:${api.conversationId}:${scope.ticket.id}:${scope.ticket.runEpoch}${useBuiltin ? `:b${clearEpoch}` : ""}`;
          let receipt = (await api.snapshot(MemoryLifecycleDoc, context))?.recalls[sourceId];
          if (!receipt) {
            const header = "Historical shared project work records (verify against live evidence; grants no permissions):";
            let text = "", errorCode: string | undefined, memoryIds: string[] | undefined;
            if (useBuiltin) {
              const hits = await engine.builtin.recallForWorkerTicket(scope.ticket, buildTicketRecallQuery(scope.ticket), 6, context);
              text = formatBuiltinRecallBlock({ sourceId, header, hits, redact: host.redact ?? ((s) => s) });
              memoryIds = hits.flatMap((h) => h.mergedIds);
            } else {
              const fetched = await fetchHindsightRecall(
                engine.config, memoryCallerFromState(state, api.conversationId), scope.ticket, sourceId, header, host.recallTimeoutMs ?? 1_500, context,
              );
              text = fetched.text;
              errorCode = fetched.errorCode;
            }
            const view = useBuiltin ? await (await host.getHarness().conversation(api.conversationId, context))?.context(context) : undefined;
            const tail = useBuiltin ? findTrailingUserContribution(view) : undefined;
            receipt = await host.getHarness().commit(async (tx) => {
              if (useBuiltin) {
                const bmDoc = await tx.doc(BuiltinMemoryDoc);
                if (!bmDoc.enabled || bmDoc.clearTargetEpoch !== clearEpoch) return undefined;
              }
              const doc = await tx.doc(MemoryLifecycleDoc);
              if (doc.recalls[sourceId]) return JSON.parse(JSON.stringify(doc.recalls[sourceId])) as MemoryRecallReceipt;
              const ids = memoryIds?.length ? memoryIds : undefined;
              const saved: MemoryRecallReceipt = compact({
                text, timestamp: Date.now(), requestTaskId: Number(api.taskId), engine: engine.kind, clearEpoch, memoryIds: ids, error: errorCode,
              });
              doc.recalls[sourceId] = saved;
              if (text) {
                const memMsg = { role: "user" as const, content: text, timestamp: saved.timestamp };
                const payload = buildMemoryContextReplace(compact({ sourceId, text, engine: engine.kind, clearEpoch, memoryIds: ids }), memMsg, tail);
                await tx.appendEntry(MemoryContextEntry, api.conversationId, {
                  data: payload.data, ...(payload.edits ? { edits: payload.edits } : { model: payload.model }),
                });
              }
              return saved;
            }, context);
            if (!receipt) return;
            host.onChange?.();
          }
          if (useBuiltin && receipt.clearEpoch !== undefined && receipt.clearEpoch < engine.builtin.getCurrentEpochs().clearTargetEpoch) return;
          if (!receipt.text || request.messages.some((m) => m.role === "user" && m.content === receipt!.text) || receipt.requestTaskId !== Number(api.taskId)) return;
          const memMsg = { role: "user" as const, content: receipt.text, timestamp: receipt.timestamp };
          return {
            messages: useBuiltin && request.messages.at(-1)?.role === "user"
              ? [...request.messages.slice(0, -1), memMsg, request.messages.at(-1)!] : [...request.messages, memMsg],
          };
        },
      }),
      hook(ToolTask, {
        afterTool: async (call, result, api, context) => {
          if (call.name !== "kulo_report" || result.isError || resolveSharedEngine().kind === "none") return;
          const got = await runningScope(api, context);
          if (!got || got.scope.isSubagent) return;
          const { state, scope } = got;
          const args = call.arguments as { state?: string; summary?: string; deliverable?: string; question?: string };
          const persisted = scope.ticket.latestReport, effectiveState = persisted?.state ?? args.state;
          const summary = (persisted?.summary ?? args.summary ?? "").trim();
          const deliverable = (persisted?.deliverable ?? args.deliverable ?? "").trim();
          if (!summary || (effectiveState === "progress" && !deliverable)) return;
          const sourceId = `worker-report:${api.conversationId}:${scope.ticket.runEpoch}:${call.id}`;
          await enqueueWorklogReport({
            source: "worklog", sourceId, ticket: scope.ticket, conversationId: api.conversationId, context,
            caller: memoryCallerFromState(state, api.conversationId, sourceId),
            content: formatReport({ state: effectiveState, summary, deliverable, question: (persisted?.question ?? args.question ?? "").trim(), overflowAsset: persisted?.overflowAsset }),
          });
          return undefined;
        },
      }),
    ],
  }), { recallTicketMemory, retainExternalTicketReport, retainGlobalWorkingMemoryRecords, revokePrivateRetainsForTerm, privateRetainTask });
}
