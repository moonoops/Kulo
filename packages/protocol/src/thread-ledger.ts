import type { LiveStreamState } from "./domain.js";

/** Ordered within one Hub incarnation. Neither entry ids nor wall time order projections. */
export interface ThreadScope {
  hubId: string;
  principalId: string;
  generation?: string;
  streamEpoch: string;
  topicId: string;
  conversationId: number;
}

export interface ThreadProjectionVersion {
  messagesRevision: number;
  liveRevision: number;
  privacyRevision: number;
  maxCommittedEntryId: number;
}

export interface LiveRunCursor {
  runId: string;
  runSeq: number;
  phase: "running" | "completed" | "aborted" | "failed";
}

export interface ThreadTombstone {
  entryId: number;
  revision: number;
  reason: "deleted" | "revoked" | "replaced";
}

/** Flat, optional wire fields so a legacy peer can still read a frame. */
export interface ThreadProjectionFields extends Partial<ThreadProjectionVersion> {
  streamEpoch?: string;
  runCursor?: LiveRunCursor | null;
  tombstones?: ThreadTombstone[];
}

export type SendKey = `req:${string}` | `sub:${string}` | `entry:${number}`;
export interface SendIdentity {
  requestId?: string;
  submissionId?: string | number;
  entryId?: number;
}

const natural = (value: number | undefined): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0;

/** Never let a missing or ambiguous control target fall through to the compatibility reply. */
export function validWorkspaceTurns(live: LiveStreamState): boolean {
  const text = (x: unknown) => typeof x === "string" && x.trim().length > 0;
  const optional = (x: unknown) => x === undefined || typeof x === "string";
  const source = (id?: number) => id === undefined || (natural(id) && id > 0);
  const validFailure = (failure: LiveStreamState["runFailure"]) => failure === undefined ||
    (failure && text(failure.reason) && optional(failure.detail) && optional(failure.provider)
      && optional(failure.stage) && source(failure.sourceMessageId));
  if (!validFailure(live.runFailure)) return false;
  const turns = live.workspaceTurns;
  if (turns === undefined) return true;
  if (!Array.isArray(turns)) return false;
  const seen = new Set<string>();
  return turns.every(turn => {
    if (!turn || !text(turn.workspaceTurnId) || turn.workspaceTurnId.length > 256 || /[\u0000-\u001f]/.test(turn.workspaceTurnId)
      || seen.has(turn.workspaceTurnId) || !text(turn.author?.id) || !text(turn.author.name)
      || !optional(turn.author.avatar) || !optional(turn.author.thinkingLevelLabel) || !optional(turn.author.thinkingLevelOverride)
      || typeof turn.busy !== "boolean" || !natural(turn.queuedCount) || !Array.isArray(turn.activeTools)
      || !turn.activeTools.every(tool => tool && text(tool.callId) && text(tool.name) && optional(tool.outputTail))
      || (turn.runSeq !== undefined && !natural(turn.runSeq))
      || (turn.responseId !== undefined && !natural(turn.responseId))
      || !source(turn.sourceMessageId)
      || !optional(turn.streamingText) || !optional(turn.streamingThinking) || !optional(turn.workId)
      || (turn.waitingFor !== undefined && !text(turn.waitingFor))
      || !validFailure(turn.runFailure)) return false;
    seen.add(turn.workspaceTurnId);
    return true;
  });
}

export function threadSendKey({ requestId, submissionId, entryId }: SendIdentity): SendKey | undefined {
  if (requestId?.trim()) return `req:${requestId}`;
  if (typeof submissionId === "string" ? submissionId.trim() : natural(submissionId) && submissionId > 0) return `sub:${submissionId}`;
  return Number.isSafeInteger(entryId) && entryId !== 0 ? `entry:${entryId!}` : undefined;
}

/** A conflicting stronger identifier prevents a weaker alias from consuming another send. */
export function sameThreadSend(a: SendIdentity, b: SendIdentity): boolean {
  if (a.requestId && b.requestId) return a.requestId === b.requestId;
  const x = threadSendKey({ submissionId: a.submissionId });
  const y = threadSendKey({ submissionId: b.submissionId });
  if (x && y) return x === y;
  return natural(a.entryId) && a.entryId > 0 && a.entryId === b.entryId;
}

export interface ThreadProjection {
  scope: ThreadScope;
  version: ThreadProjectionVersion;
  run: LiveRunCursor | null;
  tombstones: readonly ThreadTombstone[];
  retiredEpochs: readonly string[];
  closedRuns: ReadonlySet<string>;
  // Zero is a valid initial revision. Receiving one lane never consumes its sibling.
  hasMessages: boolean;
  hasLive: boolean;
}

export function emptyThreadProjection(scope: ThreadScope): ThreadProjection {
  return {
    scope, version: { messagesRevision: 0, liveRevision: 0, privacyRevision: 0, maxCommittedEntryId: 0 },
    run: null, tombstones: [], retiredEpochs: [], closedRuns: new Set(), hasMessages: false, hasLive: false,
  };
}

type Lane = "snapshot" | "messages" | "live" | "privacy" | "page" | "committed";
export interface ThreadDecision {
  projection: ThreadProjection;
  messages: boolean;
  live: boolean;
  privacyChanged: boolean;
  invalidate: boolean;
  reset: boolean;
}

function advanceRun(p: ThreadProjection, cursor: LiveRunCursor | null | undefined) {
  const last = p.run;
  if (!cursor) return true;
  if (!cursor.runId || !natural(cursor.runSeq) || !["running", "completed", "aborted", "failed"].includes(cursor.phase)) return false;
  if (p.closedRuns.has(cursor.runId) && cursor.phase === "running") return false;
  if (last?.runId !== cursor.runId) return !p.closedRuns.has(cursor.runId);
  return cursor.runSeq > last.runSeq && (last.phase === "running" || cursor.phase === last.phase);
}

/**
 * Caller verifies connection and selection first. A different identity or selected
 * conversation needs a fresh ledger. Only a snapshot may replace an opaque epoch.
 * A page is content only and can never advance either current-window watermark.
 */
export function advanceThreadProjection(
  prev: ThreadProjection, scope: ThreadScope, lane: Lane, frame: ThreadProjectionFields,
): ThreadDecision | undefined {
  const old = prev.scope;
  if (scope.hubId !== old.hubId || scope.principalId !== old.principalId || scope.generation !== old.generation ||
    scope.topicId !== old.topicId || scope.conversationId !== old.conversationId) return;
  if (frame.streamEpoch !== undefined && scope.streamEpoch !== frame.streamEpoch) return;
  const reset = scope.streamEpoch !== old.streamEpoch;
  if (reset && (lane !== "snapshot" || !scope.streamEpoch || prev.retiredEpochs.includes(scope.streamEpoch))) return;
  const p = reset ? { ...emptyThreadProjection(scope), retiredEpochs: [...prev.retiredEpochs, old.streamEpoch] } : prev;
  const { messagesRevision: mr, liveRevision: lr, privacyRevision: pr, maxCommittedEntryId: max } = frame;
  if ([mr, lr, pr, max].some(n => n !== undefined && !natural(n))) return;
  const v = p.version;
  if (lane !== "privacy" && (pr ?? 0) < v.privacyRevision) return;
  if (lane === "privacy" && pr !== undefined && pr < v.privacyRevision) return;
  const privacyRevision = pr ?? v.privacyRevision;
  let tombstones = p.tombstones;
  if (frame.tombstones?.length) {
    const byId = new Map(tombstones.map(t => [t.entryId, t]));
    for (const t of frame.tombstones) {
      if (!Number.isSafeInteger(t.entryId) || !natural(t.revision) || t.revision > privacyRevision ||
        !["deleted", "revoked", "replaced"].includes(t.reason)) return;
      if ((byId.get(t.entryId)?.revision ?? -1) < t.revision) byId.set(t.entryId, t);
    }
    if (byId.size !== tombstones.length || tombstones.some(t => byId.get(t.entryId) !== t)) tombstones = [...byId.values()];
  }
  const privacyChanged = privacyRevision > v.privacyRevision || tombstones !== p.tombstones;
  // The Hub advances privacy once per removed entry plus bulk redactions.
  // Old tombstones repeated on a newer frame cannot vouch for cached bodies.
  const invalidate = privacyRevision > v.privacyRevision &&
    tombstones.filter(t => t.revision > v.privacyRevision).length < privacyRevision - v.privacyRevision;
  const messages = (lane === "messages" || lane === "snapshot" || lane === "committed") &&
    (mr === undefined ? !p.hasMessages : !p.hasMessages || mr > v.messagesRevision ||
      (mr === v.messagesRevision && privacyChanged));
  const live = (lane === "live" || lane === "snapshot") &&
    (lr === undefined ? !p.hasLive : !p.hasLive || lr > v.liveRevision) && advanceRun(p, frame.runCursor);
  if (!messages && !live && !privacyChanged && !reset) return { projection: p, messages, live, privacyChanged, invalidate, reset };
  const run = live ? frame.runCursor ?? null : invalidate && p.run ? { runId: p.run.runId, runSeq: p.run.runSeq, phase: p.run.phase } : p.run;
  let closedRuns = p.closedRuns;
  if (live && p.run && p.run.runId !== run?.runId) closedRuns = new Set(closedRuns).add(p.run.runId);
  if (run && run.phase !== "running" && !closedRuns.has(run.runId)) closedRuns = new Set(closedRuns).add(run.runId);
  const version = {
    messagesRevision: messages ? mr ?? v.messagesRevision : v.messagesRevision,
    liveRevision: live ? lr ?? v.liveRevision : v.liveRevision,
    privacyRevision,
    maxCommittedEntryId: messages ? Math.max(v.maxCommittedEntryId, max ?? 0) : v.maxCommittedEntryId,
  };
  return {
    messages, live, privacyChanged, invalidate, reset,
    projection: {
      ...p, version, run, closedRuns, tombstones,
      hasMessages: p.hasMessages || (messages && mr !== undefined),
      hasLive: p.hasLive || (live && lr !== undefined),
    },
  };
}

/** Filter before merging. Existing window rows win even when a page claims a higher revision. */
export function threadPageItems<T>(
  items: readonly T[], before: number, existing: readonly T[], tombstones: readonly ThreadTombstone[],
  idOf: (item: T) => number,
): T[] {
  const seen = new Set([...existing.map(idOf), ...tombstones.map(t => t.entryId)]);
  return items.filter(item => {
    const id = idOf(item);
    if (!natural(id) || !id || id >= before || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export interface ThreadMessage extends SendIdentity {
  role: string;
  text: string;
  attachmentIds?: string[];
}
export interface ThreadRow extends ThreadMessage {
  sendKey: SendKey;
  status: "pending" | "queued" | "failed" | "committed";
}
export interface ThreadLedger extends ThreadProjection {
  messages: ThreadRow[];
}
export type ThreadEvent = { scope: ThreadScope } & (
  | { kind: "optimistic"; requestId: string; text: string; attachmentIds?: string[] }
  | { kind: "failed"; requestId: string }
  | { kind: "queued"; requestId: string; submissionId: string | number; entryId: number }
  | { kind: "snapshot"; version?: ThreadProjectionVersion; messages: ThreadMessage[]; run: LiveRunCursor | null; tombstones?: ThreadTombstone[] }
  | ({ kind: "messages"; messages: ThreadMessage[] } & ThreadProjectionFields)
  | ({ kind: "committed"; message: ThreadMessage } & ThreadProjectionFields)
  | ({ kind: "live"; run: LiveRunCursor | null } & ThreadProjectionFields)
  | ({ kind: "privacy" } & ThreadProjectionFields)
  | ({ kind: "page"; messages: ThreadMessage[]; beforeEntryId: number } & ThreadProjectionFields)
);

const matches = (a: ThreadRow, b: ThreadMessage) =>
  a.role === "user" && b.role === "user" ? sameThreadSend(a, b) : a.entryId !== undefined && a.entryId === b.entryId;

function rowFor(m: ThreadMessage, previous?: ThreadRow): ThreadRow {
  const requestId = m.requestId ?? previous?.requestId;
  const submissionId = m.submissionId ?? previous?.submissionId;
  const sendKey = previous?.sendKey ?? threadSendKey(m);
  if (!sendKey) throw new Error("Thread entry requires an exact identifier");
  return {
    sendKey, ...(requestId && { requestId }), ...(submissionId !== undefined && { submissionId }),
    ...(m.entryId !== undefined && { entryId: m.entryId }), role: m.role, text: m.text,
    ...(m.attachmentIds && { attachmentIds: m.attachmentIds }),
    status: !m.entryId ? "pending" : m.entryId < 0 ? "queued" : "committed",
  };
}

/** Pure transcript reducer. Optimistic content is replaced only by an exact echo. */
export function reduceThreadLedger(state: ThreadLedger | undefined, e: ThreadEvent): ThreadLedger {
  const prev = state ?? { ...emptyThreadProjection(e.scope), messages: [] };
  const local = e.kind === "optimistic" || e.kind === "queued" || e.kind === "failed";
  const fields = e.kind === "snapshot" ? { ...e.version, runCursor: e.run, tombstones: e.tombstones }
    : e.kind === "live" ? { ...e, runCursor: e.run } : local ? {} : e;
  const decision = advanceThreadProjection(prev, e.scope, local ? "privacy" : e.kind, fields);
  if (!decision) return prev;
  const { projection: p, reset, privacyChanged } = decision;
  let messages = reset ? prev.messages.filter(m => m.status === "pending" || m.status === "failed") : prev.messages;
  if (local) {
    if (!e.requestId) return prev;
    const i = messages.findIndex(m => m.role === "user" && m.requestId === e.requestId);
    if (e.kind === "optimistic") {
      if (i >= 0) return prev;
      return { ...p, messages: [...messages, rowFor({ ...e, role: "user" })] };
    }
    const row = messages[i];
    if (!row || row.status === "committed") return prev;
    messages = [...messages];
    messages[i] = e.kind === "failed" ? { ...row, status: "failed" } : rowFor({ ...row, ...e }, row);
    return { ...p, messages };
  }
  if (privacyChanged) {
    const blocked = new Set(p.tombstones.map(t => t.entryId));
    messages = messages.filter(m => !m.entryId || (!blocked.has(m.entryId) && (!decision.invalidate || m.entryId < 0)));
  }
  if (e.kind === "page" && !privacyChanged) {
    const rows = threadPageItems(e.messages, e.beforeEntryId, messages, p.tombstones, m => m.entryId ?? 0);
    messages = [...rows.filter(m => !messages.some(row => matches(row, m))).map(m => rowFor(m)), ...messages];
  } else if (decision.messages && (e.kind === "snapshot" || e.kind === "messages" || e.kind === "committed")) {
    const incoming = e.kind === "committed" ? [e.message] : e.messages;
    const result = e.kind === "committed" ? [...messages] : messages.filter(m => m.status !== "committed");
    let max = p.version.maxCommittedEntryId;
    for (const m of incoming) {
      if (!m.entryId || p.tombstones.some(t => t.entryId === m.entryId)) continue;
      const i = result.findIndex(row => matches(row, m));
      const old = result[i] ?? messages.find(row => matches(row, m));
      const row = old?.status === "committed" && m.entryId < 0 ? old : rowFor(m, old);
      if (i >= 0) result[i] = row;
      else result.push(row);
      max = Math.max(max, m.entryId);
    }
    messages = result.sort((a, b) => (a.status === "committed" ? a.entryId! : Infinity) - (b.status === "committed" ? b.entryId! : Infinity));
    return { ...p, version: { ...p.version, maxCommittedEntryId: max }, messages };
  }
  return { ...p, messages };
}
