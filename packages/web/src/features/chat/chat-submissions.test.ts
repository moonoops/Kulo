import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatDisplayItem, ClientToHubMessage } from "@kulo/protocol";
import {
  chatDeliveryLabel, consumedOutboxReceipts, consumePersistedDraft, mergeChatHistory,
  mergeChatSubmissions, outboxSubmissions, reconcileSubmissions, splitChatTimeline,
  type ChatViewItem, type PendingSubmissionBackup,
} from "./reliable-outbox";
import {
  nextTransientDeliveryRevealMs, TRANSIENT_DELIVERY_DELAY_MS,
  visibleChatDeliveryLabel, visibleTaskSubmissionStatus,
} from "./conversation-scene";
import {
  deliveryIntentKey, newDeliveryId, sendWithAcknowledgement,
  type PendingWsAcknowledgement, type ReliableOutboxRecord,
} from "./reliable-outbox";

let localId = -100;
const send = (requestId: string, content = "存", topicId = "root") =>
  ({ type: "chat.send" as const, topicId, content, requestId, whenBusy: "steer" as const });
const bak = (id: string, patch: Partial<PendingSubmissionBackup> = {}): PendingSubmissionBackup => ({
  topicId: "t1", draftKey: "topic:t1", rawUserText: "补", draftAttachments: [],
  state: "sending", localMessageId: --localId, createdAt: 100, envelope: send(id, "补", "t1"), ...patch,
});
const rec = (patch: Partial<ReliableOutboxRecord> = {}): ReliableOutboxRecord => ({
  id: "one", scope: "hub", sequence: 1, createdAt: 100, state: "queued",
  attempt: 0, nextAttemptAt: 0, envelope: send("one"), ...patch,
});
const uMsg = (id: number, text: string, p?: Partial<ChatDisplayItem>): ChatDisplayItem => ({ id, role: "user", text, ...p });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("chat submissions, delivery status & WS acknowledgements", () => {
  it("merges, reconciles, projects outbox records, consumes receipts, and trims drafts", () => {
    const [p1, p2] = [bak("one", { state: "accepted", submissionId: 42 }), bak("two", { state: "unconfirmed_disconnect" })];
    const items = mergeChatSubmissions([], [p1, p2], "t1");
    expect([items.map((i) => [i.requestId, i.clientSubmission?.state]), chatDeliveryLabel(items[0]!)]).toEqual([[["one", "accepted"], ["two", "unconfirmed_disconnect"]], undefined]);

    const echo = uMsg(99, "补", { submissionId: 42 });
    expect([mergeChatSubmissions([echo], [p1], "t1"), reconcileSubmissions([p1], [echo], "t1"), mergeChatSubmissions([echo], [bak("new")], "t1").length]).toEqual([[echo], [], 2]);
    for (const badId of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(mergeChatSubmissions([uMsg(99, "补", { submissionId: badId })], [bak("b", { submissionId: badId })], "t1")).toHaveLength(2);
    }

    const failed = bak("f1", { state: "failed", error: "断", createdAt: 100 });
    const srv: ChatDisplayItem[] = [{ id: 20, role: "assistant", text: "答", createdAt: 300 }, uMsg(21, "后", { createdAt: 200 })];
    const merged = mergeChatSubmissions(srv, [failed], "t1");
    expect([merged.map((i) => i.id), chatDeliveryLabel(merged[0]!), reconcileSubmissions([p1, p2], [], "t2")]).toEqual([[failed.localMessageId, 20, 21], "发送失败：断", [p2]]);

    const tail = splitChatTimeline(mergeChatSubmissions([{ id: 4, role: "assistant", text: "中" }, uMsg(-8, "一", { delivery: "queued" }), uMsg(-9, "二", { delivery: "paused" })], [bak("3")], "t1"));
    expect([tail.transcript.length, tail.pending.length, chatDeliveryLabel(tail.pending[1]!)]).toEqual([1, 3, "待继续"]);
    const hist = mergeChatHistory([uMsg(1, "旧"), { id: 2, role: "assistant", text: "旧" }], [{ id: 2, role: "assistant", text: "新" }, uMsg(-8, "补", { delivery: "queued" })]);
    expect(hist.map((i) => [i.id, i.text])).toEqual([[1, "旧"], [2, "新"], [-8, "补"]]);

    const att = { id: "a1", name: "a.png", mimeType: "image/png", kind: "image" as const, size: 42, url: "/api/uploads/a1" };
    const r = outboxSubmissions(JSON.parse(JSON.stringify([rec({ envelope: { ...send("one"), attachments: [att] } })])))[0]!;
    expect([r.draftAttachments[0]?.attachment, r.draftAttachments[0]?.previewUrl, chatDeliveryLabel(mergeChatSubmissions([], [r], "root")[0]!)]).toEqual([att, undefined, "待发送"]);

    const ordered = mergeChatSubmissions([], outboxSubmissions([rec({ id: "two", sequence: 2, envelope: send("two", "后") }), rec({ createdAt: 200 })]), "root");
    const [uncertain, accepted] = outboxSubmissions([rec({ attempt: 1 }), rec({ id: "acc", state: "accepted", ack: { submissionId: 42 } })]);
    expect([ordered.map((i) => i.requestId), uncertain?.state, accepted?.submissionId]).toEqual([["one", "two"], "unconfirmed_disconnect", 42]);

    const recs = [
      rec(), rec({ id: "acc", state: "accepted", envelope: send("acc", "同") }),
      rec({ id: "off", state: "accepted", envelope: send("off", "他", "other") }),
      rec({ id: "cmd", state: "accepted", envelope: { type: "ticket.stop", ticketId: "T1", commandId: "cmd" } }),
    ];
    expect([
      consumedOutboxReceipts(recs, [uMsg(7, "同", { requestId: "diff" })], "root"),
      consumedOutboxReceipts(recs, [uMsg(7, "同", { requestId: "acc" })], "root"),
    ]).toEqual([["off", "cmd"], ["acc", "off", "cmd"]]);
    const steer = outboxSubmissions([rec({
      id: "s1", envelope: { type: "ticket.steer", ticketId: "T1", text: "补", commandId: "s1" },
      metadata: { topicId: "root", draftKey: "ticket:T1", rawUserText: "补" },
    })])[0]!;
    expect([steer.draftKey, mergeChatSubmissions([], [steer], "root"), consumePersistedDraft({ a: "原", b: "他" }, "a", "原"), consumePersistedDraft({ a: "原\n补" }, "a", "原")])
      .toEqual(["ticket:T1", [], { a: "", b: "他" }, { a: "\n补" }]);
  });

  it("suppresses transient labels, canonicalizes keys, and manages WS ACKs", async () => {
    const t0 = 10_000;
    const item = (state: NonNullable<ChatViewItem["clientSubmission"]>["state"], err?: string): ChatViewItem =>
      ({ id: -1, role: "user", text: "hi", requestId: "r1", createdAt: t0, clientSubmission: { key: "r1", state, error: err } });
    const labels: [ChatViewItem, boolean, number, string | undefined][] = [
      [item("sending"), true, t0 + TRANSIENT_DELIVERY_DELAY_MS - 1, undefined],
      [item("sending"), true, t0 + TRANSIENT_DELIVERY_DELAY_MS, "发送中"],
      [item("queued"), false, t0, "待发送"],
      [item("unconfirmed_disconnect"), true, t0, "待确认"],
      [item("failed", "异"), true, t0, "发送失败：异"],
    ];
    for (const [it, on, now, exp] of labels) expect(visibleChatDeliveryLabel(it, on, now)).toBe(exp);
    const task = bak("c1", { draftKey: "ticket:T1", createdAt: t0, envelope: { type: "ticket.steer", ticketId: "T1", text: "继", commandId: "c1" } });
    expect([
      visibleTaskSubmissionStatus(task, true, t0 + 300),
      visibleTaskSubmissionStatus(task, true, t0 + TRANSIENT_DELIVERY_DELAY_MS),
      nextTransientDeliveryRevealMs([{ state: "sending", createdAt: t0 - 400 }, { state: "queued", createdAt: t0 - 1200 }], true, t0),
      nextTransientDeliveryRevealMs([{ state: "queued", createdAt: t0 }], false, t0),
    ]).toEqual([undefined, "发送中", TRANSIENT_DELIVERY_DELAY_MS - 1200, undefined]);

    expect(deliveryIntentKey({ type: "ticket.stop", ticketId: "T1", reason: "停", commandId: "1" }))
      .toBe(deliveryIntentKey({ reason: "停", ticketId: "T1", type: "ticket.stop", commandId: "2" }));
    expect(deliveryIntentKey({ type: "schedule.stop", ticketId: "T1" }))
      .not.toBe(deliveryIntentKey({ type: "schedule.delete", ticketId: "T1" }));
    let v = 0;
    vi.stubGlobal("crypto", { getRandomValues: (b: Uint8Array) => b.fill(++v) });
    const id1 = newDeliveryId("web");
    expect([/^web:[a-f0-9]{32}$/.test(id1), newDeliveryId("web") !== id1]).toEqual([true, true]);

    vi.useFakeTimers();
    const [pending, onSend] = [new Map<string, PendingWsAcknowledgement<number>>(), vi.fn()];
    const mk = (id: string, kind: ClientToHubMessage["type"], ms = 100, s: () => void = onSend) =>
      sendWithAcknowledgement(pending, id, kind, s, () => new Error("待确认"), ms);
    const p1 = mk("m1", "chat.send");
    expect([mk("m1", "chat.send") === p1, onSend.mock.calls.length]).toEqual([true, 1]);
    await expect(mk("m1", "chat.retry")).rejects.toThrow("另一项请求");
    pending.get("m1")!.resolve(42);
    expect(await p1).toBe(42);
    const [p2, p3] = [mk("m2", "chat.send", 100), mk("m3", "chat.send", 500)];
    const rej = expect(p2).rejects.toThrow("待确认");
    await vi.advanceTimersByTimeAsync(100);
    await rej;
    expect([...pending.keys()]).toEqual(["m3"]);
    pending.get("m3")!.resolve(7);
    expect(await p3).toBe(7);
    await expect(
      mk("m4", "chat.send", 100, () => {
        throw new Error("closed");
      }),
    ).rejects.toThrow("closed");
    expect(pending.size).toBe(0);
  });
});
