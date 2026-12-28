import { LiveDoc, type ConversationId, type EntryId, type SubmissionId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { compile, int, opt, str } from "@earendil-works/pi-schema";
import { redactSecrets, redactSensitiveText, WORKSPACE_WATCH_DESCRIPTION } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { defineJsonTool, strEnum, toolObj } from "./core/tool-helpers.js";
import { asRecord, compact } from "./core/validation.js";
import { KuloStateDoc, type KuloDurableState as State } from "./state.js";
import { WORKSPACE_WATCH_SILENT } from "./workspace-memory-replay.js";
import { workspacePublicScope } from "./workspace-public-scope.js";
import { isWorkspaceAgentEnabled } from "./workspace-system-agents.js";
import { hasOpenWorkspaceWork } from "./workspace-ticket-source.js";
import { workspaceTopic } from "./workspace-topic.js";

// A lane can be reused. The original public message and recipient are the
// identity of a request, including when the same message names several people.
export const workspaceWatchRef = (sourceEntryId: number, memberId: string) => `w${sourceEntryId}:${memberId}`;
export { WORKSPACE_WATCH_SILENT };
export type WorkspaceWatch = {
  laneCid: number; sourceEntryId: number; memberId: string; ref: string; after: number; note?: string;
};
type Change = { ref: string; cursor: number; terminal: boolean };
type Group = { watching: WorkspaceWatch[]; latest: Change[] };
export type WorkspaceWatchState = Record<string, Group>;

type Source = Pick<WorkspaceWatch, "sourceEntryId" | "memberId">;
const origin = (v: Source) => workspaceWatchRef(v.sourceEntryId, v.memberId);
export function workspaceWatchTarget(ref: string) {
  const split = ref.indexOf(":"), id = Number(ref.slice(1, split)), member = ref.slice(split + 1);
  if (Number.isSafeInteger(id) && id > 0 && member && ref === workspaceWatchRef(id, member)) return { id, member };
}
export const workspaceWatchId = (w: WorkspaceWatch) => canonicalFingerprint([origin(w), w.ref, w.after]).slice(0, 24);
const group = (st: Readonly<State>, cid: number) => st.workspaceWatches?.[String(cid)];
const latest = (st: Readonly<State>, cid: number, ref: string) => group(st, cid)?.latest.find(c => c.ref === ref);
export const workspaceWatchCursor = (st: Readonly<State>, cid: number, ref: string) => latest(st, cid, ref)?.cursor ?? 0;

function ensure(st: State, cid: number): Group {
  st.workspaceWatches ??= {};
  st.workspaceWatches[String(cid)] ??= { watching: [], latest: [] };
  // Re-read the tracked document value. The initializer is a plain object
  // and mutating it would lose the first subscription on commit.
  return st.workspaceWatches[String(cid)]!;
}

function visible(st: Readonly<State>, cid: number, memberId: string) {
  const tid = st.conversationToTopic?.[String(cid)];
  const topic = tid ? st.topics?.[tid] : undefined;
  const scope = topic?.collaboration;
  return topic?.conversationId === cid && tid !== "root" && !topic.archived && !topic.archivedFromRoot && topic.deletedAt == null
    && !!scope && scope.kind !== "direct" && scope.enabled !== false && scope.members.includes(memberId)
    && (memberId === "kulo" || st.workspaceAgents?.[memberId]?.id === memberId) && isWorkspaceAgentEnabled(st, memberId);
}

export function workspaceWatches(st: Readonly<State>, cid: number): WorkspaceWatch[] {
  return (group(st, cid)?.watching ?? []).map(w => ({ ...w }));
}

// A public change can arrive while the agent processes a user correction.
// Until the continuation is admitted it can still be withdrawn by its owner.
function withdraw(st: State, cid: number, matches: (w: WorkspaceWatch) => boolean): number {
  const g = group(st, cid);
  const before = (g?.watching.length ?? 0) + (st.workspaceWakes?.length ?? 0);
  if (g) g.watching = g.watching.filter(w => !matches(w));
  if (st.workspaceWakes?.length) st.workspaceWakes = st.workspaceWakes.filter(w => w.groupCid !== cid || !matches(w));
  return before - (g?.watching.length ?? 0) - (st.workspaceWakes?.length ?? 0);
}

/** Stop waiting for a particular request without stopping the person it follows. */
export function cancelWorkspaceWatches(st: State, cid: number, memberId?: string, sourceEntryId?: number, watchId?: string): number {
  return withdraw(st, cid, w => (memberId === undefined || w.memberId === memberId)
    && (sourceEntryId === undefined || w.sourceEntryId === sourceEntryId) && (watchId === undefined || workspaceWatchId(w) === watchId));
}

/** Remove bindings on actual membership revocation or when clearing the group. */
export function purgeWorkspaceWatches(st: State, cid: number, memberId?: string) {
  withdraw(st, cid, w => !memberId || w.memberId === memberId || workspaceWatchTarget(w.ref)?.member === memberId);
  const g = group(st, cid);
  if (!g) return;
  if (!memberId) { delete st.workspaceWatches![String(cid)]; return; }
  g.latest = g.latest.filter(c => workspaceWatchTarget(c.ref)?.member !== memberId);
}

/** Called in the transaction that publishes a complete public change. The
 * caller admits these continuations to the durable inbox in that same commit. */
export function publishWorkspaceChange(
  st: State, cid: number, ref: string, entryId: number, terminal: boolean,
): WorkspaceWatch[] {
  const previous = latest(st, cid, ref);
  if (previous && (previous.cursor > entryId || (previous.cursor === entryId && (previous.terminal || !terminal)))) return [];
  const g = ensure(st, cid);
  const update = { ref, cursor: entryId, terminal };
  // Only the latest public version matters. Keep live references and a short
  // tail for a turn that saw the request before the last reply was committed.
  const queued = new Set(st.workspaceWakes?.filter(w => w.groupCid === cid).map(w => w.ref));
  let ended = 0;
  g.latest = [update, ...g.latest.filter(c => c.ref !== ref)].filter(c => !c.terminal || queued.has(c.ref) || ++ended <= 64);
  const matches = g.watching.filter(w => w.ref === ref && (w.after < entryId || terminal));
  if (!matches.length) return [];
  const ready = matches.filter(w => visible(st, cid, w.memberId)).map(w => ({ ...w }));
  g.watching = g.watching.filter(w => w.ref !== ref || (!terminal && w.after >= entryId));
  return ready;
}

export function recordWorkspaceChange(
  st: State, groupCid: number, memberId: string, sourceEntryId: number, cursor: number, terminal: boolean,
) {
  const topic = st.topics?.[st.conversationToTopic?.[String(groupCid)] ?? ""];
  if (!topic || topic.deletedAt || topic.archived || topic.conversationId !== groupCid) return;
  const ref = workspaceWatchRef(sourceEntryId, memberId);
  for (const w of publishWorkspaceChange(st, groupCid, ref, cursor, terminal)) {
    st.workspaceWakes ??= [];
    const pending = st.workspaceWakes;
    const current = pending.findIndex(x => x.groupCid === groupCid && x.memberId === w.memberId && x.sourceEntryId === w.sourceEntryId);
    const update = { ...w, groupCid, cursor, revision: topic.assistantRevision ?? 0 };
    if (current >= 0) pending[current] = update;
    else pending.push(update);
  }
}

function pending(st: Readonly<State>, cid: number, ref: string) {
  return Object.values(st.workspaceRuns ?? {}).some(r => !r.stopped && !r.failed && r.groupCid === cid && origin(r) === ref)
    || st.workspaceInbox?.[String(cid)]?.some(q => q.selected.some(member => workspaceWatchRef(q.entryId, member) === ref))
    || st.workspaceWakes?.some(w => w.groupCid === cid && origin(w) === ref)
    || group(st, cid)?.watching.some(w => origin(w) === ref);
}

// Cancelling a subscription, like stopping a worker, can leave a request
// without a future reply. Its subscribers should learn of that change once.
export async function finishWorkspaceRequestIfIdle(
  tx: Tx, st: State, groupCid: number, sourceEntryId: number, memberId: string, reason: string,
) {
  const ref = workspaceWatchRef(sourceEntryId, memberId);
  if (!visible(st, groupCid, memberId) || latest(st, groupCid, ref)?.terminal || pending(st, groupCid, ref)
      || await hasOpenWorkspaceWork(tx, st, groupCid, sourceEntryId, memberId)) return;
  const original = await tx.entry(sourceEntryId as EntryId);
  if (original?.conversationId !== groupCid) return;
  const project = asRecord(original.data)?.projectScope;
  const row = await tx.appendEntry(groupCid as ConversationId, { kind: "kulo.workspace.ended", data: {
    workspaceSourceEntryId: sourceEntryId, reason, projectScope: typeof project === "string" ? project : null, createdAt: Date.now(),
  } });
  recordWorkspaceChange(st, groupCid, memberId, sourceEntryId, +row.id, true);
}

export async function cancelWorkspaceWaitInTx(
  tx: Tx, st: State, cid: number, memberId: string, sourceEntryId: number, watchId: string,
) {
  const count = cancelWorkspaceWatches(st, cid, memberId, sourceEntryId, watchId);
  if (count) await finishWorkspaceRequestIfIdle(tx, st, cid, sourceEntryId, memberId, "已取消等待");
  return count;
}

// Only actual outstanding subscriptions participate, never the wording of a
// message or the identity of whoever happened to reply most recently.
function circular(watches: WorkspaceWatch[], from: string, to: string) {
  const reachable = new Set([to]);
  for (const ref of reachable) {
    if (ref === from) return true;
    for (const w of watches) if (origin(w) === ref) reachable.add(w.ref);
  }
  return false;
}

const parameters = toolObj({
  action: strEnum(["watch", "cancel"]), ref: str({ minLength: 1, maxLength: 256 }),
  after: opt(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })), note: opt(str({ minLength: 1, maxLength: 500 })),
});
const valid = compile(parameters).check;
const denied = () => new KuloHttpError(403, "workspace_scope_denied", "只能在当前群内为自己的请求设置关注。");
const unavailable = () => new KuloHttpError(404, "workspace_watch_unavailable", "该请求不可用，请从当前群的可见请求中选择。");
type Redact = (text: string) => string;

function parse(raw: unknown) {
  if (!valid(raw) || !raw.ref.trim() || raw.ref.includes("\0") || raw.note?.includes("\0")) {
    throw new KuloHttpError(400, "workspace_watch_invalid", "请提供群内的请求引用和有效的关注参数。");
  }
  return raw;
}

/** Registration and the cursor comparison share the caller's transaction. */
export function updateWorkspaceWatch(st: State, laneCid: number, raw: unknown, tickets: readonly Source[] = []) {
  const run = st.workspaceRuns?.[String(laneCid)];
  if (!run?.sourceEntryId || run.stopped || run.failed || !visible(st, run.groupCid, run.memberId)) throw denied();
  const args = parse(raw);
  const { groupCid: cid, sourceEntryId, memberId } = run;
  const { ref, after = 0 } = args;
  const g = group(st, cid);
  if (args.action === "cancel") {
    const queued = st.workspaceWakes?.filter(w => w.groupCid === cid) ?? [];
    const own = [...(g?.watching ?? []), ...queued].filter(w => w.memberId === memberId && (workspaceWatchId(w) === ref || w.ref === ref));
    if (own.length > 1) return { status: "ambiguous", watch_ids: own.map(workspaceWatchId) };
    const match = own[0];
    if (!match) return { status: "not_watching" };
    const id = workspaceWatchId(match), sourceEntryId = match.sourceEntryId;
    cancelWorkspaceWatches(st, cid, memberId, sourceEntryId, id);
    return { status: "cancelled" as const, watch_id: id, sourceEntryId };
  }
  const target = workspaceWatchTarget(ref);
  if (!target || !visible(st, cid, target.member)) throw unavailable();
  const change = latest(st, cid, ref);
  // A publication may have queued this exact request since its first tool
  // call. Reading the same update here and waking again would deliver twice.
  const acknowledge = () => {
    if (change && st.workspaceWakes?.length) st.workspaceWakes = st.workspaceWakes.filter(w =>
      w.groupCid !== cid || w.memberId !== memberId || w.sourceEntryId !== sourceEntryId || w.ref !== ref || w.cursor > change.cursor);
  };
  if (change && (change.terminal || change.cursor > after)) {
    acknowledge();
    return { status: "changed" as const, ...change };
  }
  if (!pending(st, cid, ref) && !tickets.some(t => origin(t) === ref)) throw unavailable();
  if (after !== (change?.cursor ?? 0)) throw new KuloHttpError(409, "workspace_watch_cursor", "请使用该请求上次返回的 cursor。");
  if (circular(g?.watching ?? [], origin(run), ref)) {
    throw new KuloHttpError(409, "workspace_watch_cycle", "这会造成循环等待，请利用已有信息继续或说明缺少的材料。");
  }
  const note = args.note?.trim();
  const watch = compact({ laneCid, sourceEntryId, memberId, ref, after, note: note ? redactSecrets(redactSensitiveText(note)) : undefined });
  const watches = ensure(st, cid).watching;
  const existing = watches.findIndex(w => origin(w) === origin(run) && w.ref === ref);
  if (existing < 0) watches.push(watch);
  else watches[existing] = watch;
  acknowledge();
  return { status: "watching", watch_id: workspaceWatchId(watch), ref, cursor: after, silent: WORKSPACE_WATCH_SILENT };
}

type Caller = { taskId: TaskId; callId: string } | { inputEntryIds: readonly number[] };
export async function workspaceWatchInTx(tx: Tx, laneCid: number, caller: Caller, raw: unknown, redact: Redact = redactSensitiveText) {
  const st = await tx.doc(KuloStateDoc);
  const run = st.workspaceRuns?.[String(laneCid)];
  const reply = st.workspaceReplies?.[String(laneCid)];
  const topic = workspaceTopic(st, laneCid);
  if (!run || !reply || reply.author.id !== run.memberId || topic?.conversationId !== laneCid ||
      topic.id !== st.conversationToTopic?.[run.groupCid]) throw denied();
  const input = run.submissionId as SubmissionId;
  if ("taskId" in caller) {
    const live = await tx.doc(LiveDoc, laneCid as ConversationId);
    if (!live.run?.inputs.includes(input) || !live.tools?.some(tool => tool.taskId === caller.taskId && tool.callId === caller.callId
      && tool.name === "kulo_watch" && tool.status === "running")) throw denied();
  } else {
    const sub = await tx.submission(input);
    if (sub?.conversationId !== laneCid || !sub.entry || !caller.inputEntryIds.includes(Number(sub.entry))) throw denied();
  }
  const args = parse(raw);
  const { groupCid: cid, memberId } = run;
  if (args.action === "cancel") {
    const out = updateWorkspaceWatch(st, laneCid, args);
    if (out.sourceEntryId === undefined) return out;
    await finishWorkspaceRequestIfIdle(tx, st, cid, out.sourceEntryId, memberId, "已取消等待");
    return { status: out.status, watch_id: out.watch_id };
  }
  const scope = await workspacePublicScope(tx, st, cid, memberId);
  if (!scope || !await scope.request(run.sourceEntryId, memberId)) throw denied();
  const target = workspaceWatchTarget(args.ref);
  if (!target || !await scope.request(target.id, target.member)) throw unavailable();
  const note = args.note?.trim();
  if (note && !scope.textAllowed(note)) throw new KuloHttpError(400, "workspace_watch_note", "请仅保留可在本群使用的简短续办说明。");
  // Keep only cursors in durable state. A message hidden or withdrawn since
  // publication cannot be recovered through a stale tool reference.
  const change = latest(st, cid, args.ref);
  const text = change && await scope.update(change.cursor, target.id, target.member);
  if (change && !text) throw unavailable();
  const tickets = change?.terminal || pending(st, cid, args.ref) ? [] : await scope.tickets();
  const out = updateWorkspaceWatch(st, laneCid, note ? { ...args, note: redact(note) } : args, tickets);
  return out.status === "changed" && text ? { ...out, excerpt: redactSecrets(redactSensitiveText(redact(text))).slice(0, 1000) } : out;
}

export const createWorkspaceWatchTool = (redact?: Redact) => defineJsonTool({
  name: "kulo_watch", replay: "safe", deferred: true, parameters,
  description: WORKSPACE_WATCH_DESCRIPTION,
  execute: (args, api, context) => api.commit(tx => workspaceWatchInTx(tx, Number(api.conversationId), api, args, redact), context),
});

/** Archive and deletion end every pending delivery in this group. Keep the
 * old lane identity fenced so a delayed tool cannot inherit a root scope. */
export function closeWorkspaceGroup(st: State, cid: number) {
  purgeWorkspaceWatches(st, cid);
  if (st.workspaceInbox) delete st.workspaceInbox[String(cid)];
  if (st.workspaceReplies) delete st.workspaceReplies[String(cid)];
  for (const lane of Object.values(st.workspaceLanes ?? {})) if (lane.groupCid === cid) lane.revision = -1;
  if (st.workspaceRuns) for (const [k, r] of Object.entries(st.workspaceRuns)) if (r.groupCid === cid) delete st.workspaceRuns[k];
}
