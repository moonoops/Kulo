import { addExternalAgentTokenUsage, isExternalAgentTokenUsage } from "@kulo/protocol";
import type { ExternalAgentRun, ExternalAgentTokenUsage, TicketRecord } from "@kulo/protocol";
import { workerRelayKey } from "../../packages/hub/src/scheduler-relay.js";
import {
  isTicketDeliverablePublished, isVerificationBoundToCurrentTicket, readTicketDeliveryReceipt,
} from "../../packages/hub/src/work-verification.js";

type Ticket = Readonly<TicketRecord>;
type Request = { runEpoch: number; requestId: string; sourceEntryId: number };
type Origin = { conversationId: number; sourceEntryId: number; receivedAt?: number };
type Instrumentation = Pick<Origin, "conversationId" | "sourceEntryId"> & {
  // Deltas, never client/Env wall times. Only an observing client can supply these.
  submitToAckMs?: number; ackToStatusPaintMs?: number; ackToWordsPaintMs?: number; ackToOpenableMs?: number;
};
export type ExecutionTrace = {
  origin: Origin;
  tickets: readonly Ticket[];
  runs?: readonly ExternalAgentRun[];
  mainRequests?: readonly Request[];
  client?: Instrumentation;
  // The observer supplies only calls from this case. A replay runs one case per isolated Hub.
  calls?: ReadonlyArray<{ purpose: "chat" | "coordination" | "worker" | "sorter" | "background"; inputBytes: number }>;
  tools?: ReadonlyArray<{ ok: boolean; code?: string; elapsedMs?: number }>;
};

const count = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : null;
const elapsed = (start?: number, end?: number) =>
  count(start) !== null && count(end) !== null ? count(end! - start!) : null;

function safeUsage(u?: ExternalAgentTokenUsage) {
  if (!isExternalAgentTokenUsage(u)) return;
  return { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, totalTokens: u.totalTokens };
}

// Only classify explicit codes. Raw error text and tool arguments can include private content.
export function toolCategory(code?: string) {
  switch (code) {
    case "invalid_input": case "invalid_arguments": case "invalid_params": return "input";
    case "runaway_action_blocked": case "same_error_family": return "repeated";
    case "permission_denied": case "forbidden": return "permission";
    case "total_timeout": case "timeout": case "idle_timeout": case "first_response_timeout": return "timeout";
    case "offline": case "disconnect": return "connection";
    default: return "other";
  }
}

export function currentParentAcceptance(t: Ticket) {
  const child = t.executionRoute;
  if (child?.kind === "assignment" && t.status === "ready" && t.latestReport?.state === "ready" &&
      child.accepted?.runEpoch === t.runEpoch && child.receipt?.runEpoch === t.runEpoch &&
      child.receipt.key === child.accepted.key && child.receipt.key === workerRelayKey(t)) return child.accepted.at;
}

/** Project one operation family in memory. No durable IDs, raw events, absolute timestamps or prompts leave this function. */
export function measureExecution({ origin, tickets, mainRequests = [], runs = [], client, calls, tools }: ExecutionTrace) {
  const { conversationId: cid, sourceEntryId, receivedAt } = origin;
  const observed = client?.conversationId === cid && client.sourceEntryId === sourceEntryId ? client : undefined;
  const scoped = tickets.filter(t => t.originConversationId === cid);
  const roots = scoped.filter(t => t.executionRoute
    ? t.executionRoute.version === 1 && t.executionRoute.kind === "own" && t.executionRoute.sourceEntryIds.includes(sourceEntryId)
    : t.memberExecution?.sourceEntryId === sourceEntryId);
  const ordered = [...roots, ...scoped.filter(t => {
    const route = t.executionRoute;
    return route?.version === 1 && route.kind === "assignment" && roots.some(p =>
      p.executionRoute?.kind === "own" && p.id === route.parentId && p.runEpoch === route.parentEpoch &&
      p.executionRoute.revision === route.revision);
  })];
  const operations = new Map<string, number>();
  const ticketNumbers = new Map<string, number>();
  const external: Array<{ request: number; ticket: number | null; state: string; firstMessageFromRunMs: number | null;
    usage: ExternalAgentTokenUsage | null }> = [];
  const seen = new Set<string>();
  let reported: ExternalAgentTokenUsage | undefined;
  let missingRuns = 0;
  function addRun(requestId: string | undefined, taskId: string, epoch: number, ticket: number | null) {
    const identity = JSON.stringify([taskId, epoch, requestId]);
    if (!requestId || seen.has(identity)) return;
    seen.add(identity);
    // Repeated inspect calls contain snapshots of the same cumulative usage. Pick the latest once.
    const matches = runs.filter(run => run.id === requestId && run.runEpoch === epoch && run.taskId === taskId);
    const run = matches.sort((a, b) => a.nextSequence - b.nextSequence).at(-1);
    if (!run) { missingRuns++; return; }
    const output = safeUsage(run.tokenUsage);
    if (output) reported = addExternalAgentTokenUsage(reported, output);
    const first = run.events.find(e => e.sequence === 1)?.at;
    external.push({
      request: external.length + 1, ticket,
      state: run.state === "uncertain" && run.uncertainReason === "timeout" ? "timeout" :
        ["starting", "running", "waiting", "completed", "failed", "cancelled", "uncertain"].includes(run.state) ? run.state : "unknown",
      firstMessageFromRunMs: elapsed(first, run.events.find(e => e.type === "message")?.at),
      usage: output ?? null,
    });
  }
  for (const r of mainRequests) {
    if (r.sourceEntryId === sourceEntryId) addRun(r.requestId, `main-brain-conv-${cid}`, r.runEpoch, null);
  }
  const stages = ordered.map(t => {
    if (!operations.has(t.commandId)) operations.set(t.commandId, operations.size + 1);
    if (!ticketNumbers.has(t.id)) ticketNumbers.set(t.id, ticketNumbers.size + 1);
    const ticket = ticketNumbers.get(t.id)!;
    const a = t.delegation?.admission;
    const admission = a?.runEpoch === t.runEpoch && (!t.externalExecution?.runId || t.externalExecution.runId === a.runId)
      ? a : undefined;
    const verification = t.verification && isVerificationBoundToCurrentTicket(t) ? t.verification : undefined;
    const receipt = verification && isTicketDeliverablePublished(t) ? readTicketDeliveryReceipt(t) : undefined;
    const child = t.executionRoute?.kind === "assignment" ? t.executionRoute : undefined;
    const parentAccepted = currentParentAcceptance(t);
    addRun(t.externalExecution?.runId ?? admission?.runId, t.id, t.runEpoch, ticket);
    return {
      ticket, operation: operations.get(t.commandId)!, epoch: count(t.runEpoch),
      parent: child ? ticketNumbers.get(child.parentId) : null,
      role: child || t.memberExecution?.mode === "delegated" ? "member" : "own",
      createdMs: elapsed(receivedAt, t.createdAt), firstStartMs: elapsed(receivedAt, t.firstStartedAt),
      // A resumed ticket's queuedAt describes its new queue. Never subtract that from an older first start.
      queuedMs: elapsed(t.queuedAt, t.firstStartedAt ?? t.startedRunningAt),
      activeMs: count(t.accumulatedRunningMs), acceptedMs: elapsed(receivedAt, admission?.acceptedAt),
      reportMs: elapsed(receivedAt, t.latestReport?.at), completedMs: elapsed(receivedAt, t.completedAt),
      reworks: count(child?.history?.filter(h => h.outcome === "revise").length ?? t.delegation?.reworkCount),
      revision: count(t.executionRoute?.revision), parentAcceptedMs: elapsed(receivedAt, parentAccepted),
      accepted: verification ? verification.verdict === "accepted" : null,
      verifiedMs: elapsed(receivedAt, verification?.verifiedAt),
      deliveredMs: elapsed(receivedAt, receipt?.deliveredAt),
    };
  });
  const errors = { input: 0, repeated: 0, permission: 0, timeout: 0, connection: 0, other: 0 };
  for (const tool of tools ?? []) if (!tool.ok) errors[toolCategory(tool.code)]++;
  return {
    version: 1, stages,
    client: { submitToAckMs: count(observed?.submitToAckMs), ackToStatusPaintMs: count(observed?.ackToStatusPaintMs),
      ackToWordsPaintMs: count(observed?.ackToWordsPaintMs), ackToOpenableMs: count(observed?.ackToOpenableMs) },
    external, missingRuns, reportedUsage: reported ?? null,
    unmeteredRuns: missingRuns + external.filter(run => !run.usage).length,
    modelCalls: calls ? {
      chat: calls.filter(c => c.purpose === "chat").length, worker: calls.filter(c => c.purpose === "worker").length,
      coordination: calls.filter(c => c.purpose === "coordination").length,
      background: calls.filter(c => c.purpose === "background" || c.purpose === "sorter").length,
      chatInputBytes: calls.reduce((n, c) => n + (c.purpose === "chat" ? count(c.inputBytes) ?? 0 : 0), 0),
    } : null,
    tools: tools ? {
      count: tools.length, errors,
      summedMs: tools.every(t => count(t.elapsedMs) !== null) ? tools.reduce((n, t) => n + t.elapsedMs!, 0) : null,
    } : null,
  };
}
