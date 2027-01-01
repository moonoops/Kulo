import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type EntryRecord, type Harness, type Tx } from "@earendil-works/pi-durable";
import { asRecord } from "./core/validation.js";
import { MainBrainScopeError } from "./main-brain-scope.js";
import { isWorkerDecisionRequest, isWorkerRelayWakeCurrent } from "./scheduler-relay.js";
import { CoordinatorEventEntry, WorkerRelayEntry } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { isParallelWorkspaceEntry, withoutRevokedEntries } from "./workspace-memory-replay.js";
import { KuloUserEntry } from "./ui-cards.js";
import { isWorkerRelayRequest } from "./worker-relay-request.js";

export const isTicketWake = (id?: string) => isWorkerDecisionRequest(id) || isWorkerRelayRequest(id);

export async function relayIsCurrent(harness: Harness, cid: number, requestId?: string) {
  return !isTicketWake(requestId) || harness.commit((tx) => isWorkerRelayWakeCurrent(tx, requestId, cid), BG);
}

export function entryProjectScope(entry: EntryRecord) {
  if (!KuloUserEntry.is(entry) && !AssistantEntry.is(entry)
      && entry.kind !== "kulo.voice.delegation" && entry.kind !== "kulo.content_publication") {
    return undefined;
  }
  const value = asRecord(entry.data)?.projectScope;
  return value === null || typeof value === "string" ? value : undefined;
}

export function assertQueuedProject(expected: string | null | undefined, actual: string | undefined) {
  if (expected !== undefined && expected !== (actual ?? null)) {
    throw new MainBrainScopeError("目录授权已变更，消息未发送。请核对关联目录后重试。");
  }
}

export function unverifiedLegacyRelay(entry: EntryRecord) {
  if (!CoordinatorEventEntry.is(entry) || entry.data.sourceEntryKind !== WorkerRelayEntry.kind || entry.data.requestId) return false;
  const text = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
  return typeof text === "string" && /^\s*\[KULO_(WORKER_RELAY|EXTERNAL_PERMISSION)\]/.test(text);
}

export function ticketDependencies(e: EntryRecord): string[] {
  if (CoordinatorEventEntry.is(e)) return isTicketWake(e.data.requestId) ? [e.data.requestId!] : [];
  const ids = AssistantEntry.is(e) && asRecord(e.data)?.relayRequestIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && isTicketWake(id)) : [];
}

export class ExpiredRelayError extends MainBrainScopeError {
  constructor() { super("相关任务已停止或权限已变更，请重试。"); }
}

export async function assertRelayAccess(tx: Pick<Tx, "doc">, cid: number, requests: ReadonlySet<string>, finishing = false) {
  for (const id of requests) if (!await isWorkerRelayWakeCurrent(tx, id, cid, finishing)) throw new ExpiredRelayError();
}

// Never replay the unmarked replies from a previous project alongside a new, authorized user message.
export async function visibleTurnEntries(
  harness: Harness, cid: number, entries: readonly EntryRecord[], projectScope: string | undefined, authorityEpoch?: string,
) {
  const boundary = entries.findLastIndex((e) => {
    if (isParallelWorkspaceEntry(e)) return false;
    const epoch = AssistantEntry.is(e) ? asRecord(e.data)?.authorityEpoch : undefined;
    if (authorityEpoch && epoch !== undefined && epoch !== authorityEpoch) return true;
    const key = entryProjectScope(e);
    return key !== undefined && key !== (projectScope ?? null);
  });
  const prefs = (await harness.snapshot(BuiltinMemoryDoc, BG))?.preferences;
  const filtered = withoutRevokedEntries(entries.slice(boundary + 1), prefs).filter((e) => !unverifiedLegacyRelay(e) && !asRecord(e.data)?.detachedReview);
  const ids = new Set(filtered.flatMap(ticketDependencies));
  if (!ids.size) return filtered;
  const permitted = await harness.commit(async (tx) => {
    const allowed = new Set<string>();
    for (const id of ids) if (await isWorkerRelayWakeCurrent(tx, id, cid)) allowed.add(id);
    return allowed;
  }, BG);
  return filtered.filter((e) => ticketDependencies(e).every((id) => permitted.has(id)));
}
