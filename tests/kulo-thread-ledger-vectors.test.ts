import { describe, expect, it } from "vitest";
import {
  reduceThreadLedger, threadPageItems, threadSendKey, type ChatDisplayItem, type ThreadEvent, type ThreadLedger,
} from "@kulo/protocol";
import { currentThreadPage, type HubState, type PatchHubState } from "../packages/web/src/kulo-api";
import { TopicMemoryCache } from "../packages/web/src/features/chat/offline-cache-client";
import { dispatchHubWsMessage, type IncomingHubMsg, type WsCtx } from "../packages/web/src/kulo-api-ws";
import { bindSendAliases, mergeChatSubmissions, outboxSubmissions, type ReliableOutboxRecord } from "../packages/web/src/features/chat/reliable-outbox";
import fixture from "./fixtures/thread-ledger-vectors.json" with { type: "json" };

const { scopes, vectors } = fixture;
const scopeOf = (name: string) => scopes[name as keyof typeof scopes];
type Event = typeof vectors[number]["events"][number];
type Row = typeof vectors[number]["expected"]["messages"][number];

function replayLedger(events: Event[]) {
  let ledger: ThreadLedger | undefined;
  for (const e of events) {
    ledger = reduceThreadLedger(ledger, { ...e, scope: scopeOf(e.scope) } as ThreadEvent);
  }
  const { scope, version, run, messages, tombstones } = ledger!;
  return { scope, version, run, messages, tombstones };
}

function webThread() {
  const records: ReliableOutboxRecord[] = [];
  let state = { recentMessages: [], outboxRecords: records, ticketSnapshotVersion: 0, topicActivities: {}, agentTerminal: null } as unknown as HubState;
  const patch: PatchHubState = update => { state = typeof update === "function" ? update(state) : { ...state, ...update }; };
  const ctx = {
    ws: {}, sock: {}, r: { topic: "root", selVer: 0, seenIds: new Set(), topicCache: new TopicMemoryCache() },
    ops: { patch, applyDeliveryIdentity() {}, cancelLive() {} }, acceptsFrame: () => true,
  } as unknown as WsCtx;
  const dispatch = (frame: object) => dispatchHubWsMessage(frame as IncomingHubMsg, ctx);
  return { records, ctx, dispatch, read: () => state };
}

// Exercise the same incoming frame dispatcher and outbox projection as the browser.
// The fixture has opaque submission ids. The Hub wire encodes them as positive integers.
function replayWeb(events: Event[]) {
  const subs = [...new Set(events.map(e => e.submissionId ?? e.message?.submissionId).filter(Boolean))];
  const sub = (id?: string) => id ? subs.indexOf(id) + 1 : undefined;
  const item = (m: Omit<Row, "status" | "sendKey">): ChatDisplayItem => ({
    id: m.entryId!, role: m.role as ChatDisplayItem["role"], text: m.text,
    requestId: m.requestId, submissionId: sub(m.submissionId),
    attachments: m.attachmentIds?.map(id => ({ id, name: id, size: 1, mimeType: "text/plain", kind: "file", url: id })),
  });
  const { records, ctx, dispatch, read } = webThread();
  const snapshot = (scope: typeof scopes.primary, e?: Event) => dispatch({
    type: "hub.snapshot", selectionVersion: 0, activeTopicId: scope.topicId, activeConversationId: scope.conversationId,
    deliveryIdentity: scope, streamEpoch: scope.streamEpoch, ...e?.version,
    messages: e?.messages?.map(item) ?? [], topics: [], tickets: [],
    runCursor: e?.run, live: { busy: e?.run?.phase === "running", activeTools: [], queuedCount: 0, streamingText: e?.run?.text },
  });
  const windows = new Map<string, Map<number, ChatDisplayItem>>();
  if (events[0]!.kind !== "snapshot") snapshot(scopeOf(events[0]!.scope));
  for (const e of events) {
    const scope = scopeOf(e.scope);
    const { streamEpoch, topicId, conversationId } = scope;
    const fields = { streamEpoch, topicId, conversationId };
    const window = windows.get(streamEpoch) ?? new Map<number, ChatDisplayItem>();
    windows.set(streamEpoch, window);
    switch (e.kind) {
      case "snapshot":
        for (const row of e.messages!) window.set(row.entryId, item(row));
        snapshot(scope, e);
        break;
      case "live":
        dispatch({ type: "hub.live", ...fields, liveRevision: e.liveRevision, runCursor: e.run,
          live: { busy: e.run!.phase === "running", streamingText: e.run!.text, activeTools: [], queuedCount: 0 } });
        break;
      case "optimistic":
        records.push({
          scope: "test", id: e.requestId!, sequence: records.length + 1, createdAt: 0, state: "sending", attempt: 1, nextAttemptAt: 0,
          envelope: { type: "chat.send", topicId, content: e.text!, requestId: e.requestId!, expectedConversationId: conversationId,
            attachments: item({ ...e, text: e.text!, role: "user" }).attachments },
        });
        break;
      case "queued": {
        const r = records.find(r => r.id === e.requestId)!;
        Object.assign(r, { state: "accepted", ack: { submissionId: sub(e.submissionId), conversationId } });
        const queued = item({ ...e, text: r.envelope.type === "chat.send" ? r.envelope.content : "", role: "user" });
        dispatch({ type: "hub.messages", ...fields, messages: [queued] });
        expect(mergeChatSubmissions(read().recentMessages, outboxSubmissions(records), topicId, conversationId)).toEqual([queued]);
        break;
      }
      case "failed":
        records.find(r => r.id === e.requestId)!.state = "failed";
        break;
      case "committed":
        window.set(e.message!.entryId, item(e.message!));
        dispatch({ type: "hub.messages", ...fields, messagesRevision: e.messagesRevision,
          maxCommittedEntryId: Math.max(...window.keys()), messages: [...window.values()] });
        break;
      case "privacy":
        dispatch({ type: "hub.messages", ...fields, messagesRevision: 0, privacyRevision: e.privacyRevision, tombstones: e.tombstones, messages: [] });
        break;
      case "page":
        if (currentThreadPage({ ...fields, privacyRevision: e.privacyRevision }, ctx.r.thread)) {
          const rows = threadPageItems(e.messages!.map(item), e.beforeEntryId!, read().recentMessages, ctx.r.thread!.tombstones, x => x.id);
          ctx.ops.patch({ recentMessages: [...rows, ...read().recentMessages] });
        }
        break;
      default: throw new Error(e.kind);
    }
  }
  const { scope, version, run, tombstones } = ctx.r.thread!;
  const state = read();
  const messages = mergeChatSubmissions(state.recentMessages, outboxSubmissions(records), scope.topicId, scope.conversationId).map(m => {
    const submissionId = m.submissionId ? subs[m.submissionId - 1] : undefined;
    return {
      sendKey: threadSendKey({ requestId: m.requestId, submissionId, entryId: m.id }),
      requestId: m.requestId, submissionId, entryId: m.clientSubmission ? undefined : m.id, role: m.role, text: m.text,
      attachmentIds: m.attachments?.map(a => a.id), status: m.clientSubmission ? "pending" : "committed",
    };
  });
  expect(state.live.busy).toBe(run?.phase === "running");
  return { scope, version, run: run && { ...run, text: state.live.streamingText }, messages, tombstones };
}

describe("four-client thread ledger vectors", () => {
  it.each([true, false])("removes the retry link for a revoked question without affecting siblings (group %s)", (group) => {
    const { dispatch, read } = webThread();
    const scope = scopes.primary;
    const idle = { busy: false, activeTools: [], queuedCount: 0 };
    const failed = { ...idle, runFailure: { stage: "model_start", reason: "interrupted", sourceMessageId: 1 } };
    const other = { ...idle, busy: true, workspaceTurnId: "b", author: { id: "b", name: "B" }, sourceMessageId: 2 };
    const live = group ? { ...failed, busy: true, workspaceTurns: [
      { ...failed, workspaceTurnId: "a", author: { id: "a", name: "A" } }, other,
    ] } : failed;
    const version = { messagesRevision: 2, liveRevision: 1, privacyRevision: 0, maxCommittedEntryId: 2 };
    dispatch({ type: "hub.snapshot", selectionVersion: 0, activeTopicId: "root", activeConversationId: 1,
      deliveryIdentity: scope, streamEpoch: scope.streamEpoch, ...version, messages: [], topics: [], tickets: [], live });
    expect(read().live.runFailure).toEqual(failed.runFailure);
    dispatch({ type: "hub.messages", ...scope, ...version, messages: [], messagesRevision: 3, privacyRevision: 1,
      tombstones: [{ entryId: 1, revision: 1, reason: "revoked" }] });
    expect(read().live.runFailure).toBeUndefined();
    expect(read().live.workspaceTurns).toEqual(group ? [other] : undefined);
  });

  it("keeps ten distinct scenarios including restart and primary promotion", () => {
    expect(fixture.schemaVersion).toBe(1);
    expect(new Set(vectors.map(v => v.name)).size).toBe(10);
    expect(scopes.restarted.nodeId).toBe(scopes.primary.nodeId);
    expect(scopes.promoted.nodeId).not.toBe(scopes.primary.nodeId);
  });
  it.each(vectors)("$name", ({ events, expected }) => {
    const scope = scopeOf(expected.scope);
    expect(replayLedger(events)).toEqual({ ...expected, scope });
    const { nodeId: _, ...wire } = scope;
    expect(replayWeb(events)).toEqual({ ...expected, scope: wire });
  });

  it("fences the current run even after a newer run starts, including a higher late revision", () => {
    const scope = scopes.primary;
    const live = (runId: string, runSeq: number, phase: "running" | "aborted"): ThreadEvent =>
      ({ scope, kind: "live", liveRevision: runSeq, run: { runId, runSeq, phase } });
    const one = reduceThreadLedger(undefined, live("one", 1, "aborted"));
    const two = reduceThreadLedger(one, live("two", 2, "running"));
    expect(reduceThreadLedger(two, live("one", 3, "running"))).toEqual(two);
    expect(reduceThreadLedger(two, { ...live("two", 4, "running"), scope: { ...scope, generation: "other" } })).toEqual(two);
  });

  it("adds missing page entries only below the requested bound and keeps the live watermark", () => {
    const scope = scopes.primary;
    const message = (entryId: number, text: string) => ({ entryId, text, role: "user" });
    const start = reduceThreadLedger(undefined, { kind: "committed", scope, messagesRevision: 5, message: message(5, "new") });
    const paged = reduceThreadLedger(start, { kind: "page", scope, messagesRevision: 4, beforeEntryId: 8,
      messages: [message(-1, "queued"), message(2, "old"), message(5, "stale"), message(8, "outside")] });
    expect(paged.messages.map(m => m.text)).toEqual(["old", "new"]);
    expect(paged.version).toEqual(start.version);
  });

  it("never downgrades a committed send on a legacy queued replay, even in an overlapping window", () => {
    const scope = scopes.primary;
    const row = { role: "user" as const, text: "echo", requestId: "a", submissionId: 7 };
    const sent = { ...row, id: 10 }, queued = { ...row, id: -7 };
    const committed = reduceThreadLedger(undefined, { scope, kind: "messages", messages: [{ ...row, entryId: sent.id }] });
    const next = reduceThreadLedger(committed, { scope, kind: "messages", messages: [{ ...row, entryId: queued.id }] });
    expect(next.messages).toEqual(committed.messages);
    expect(bindSendAliases([queued], [sent], [])).toEqual([sent]);
    expect(bindSendAliases([queued, sent], [], [])).toEqual([sent]);
    expect(bindSendAliases([sent, { ...queued, requestId: undefined }], [], [])).toEqual([sent]);
    const other = { ...queued, requestId: "other" };
    expect(bindSendAliases([other], [sent], [])).toEqual([other]);
  });
});
