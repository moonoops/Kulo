import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatDisplayItem, ClientToHubMessage, LiveStreamState, ToolActionMeta } from "@kulo/protocol";
import { deferred } from "../../../test/helpers/react-harness";
import { nextTransientDeliveryRevealMs, TRANSIENT_DELIVERY_DELAY_MS,
  visibleChatDeliveryLabel, visibleTaskSubmissionStatus, } from "./conversation-scene";
import { LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS, resolveLiveWaitStatus, resolveToolActionLabel} from "./live-status";
import { ReliableOutbox, chatDeliveryLabel, consumedOutboxReceipts, consumePersistedDraft,
  createMemoryOutboxStorage, deliveryIntentKey, isReliableEnvelope, mergeChatHistory,
  mergeChatSubmissions, newDeliveryId, outboxSubmissions, reconcileSubmissions,
  reliableEnvelopeId, sendWithAcknowledgement, splitChatTimeline, withReliableId,
  type ChatViewItem, type PendingSubmissionBackup, type PendingWsAcknowledgement,
  type ReliableEnvelope, type ReliableOutboxAck, type ReliableOutboxOptions,
  type ReliableOutboxRecord, type ReliableOutboxStorage, } from "./reliable-outbox";
import { resolveFailedChatRetryEnvelope } from "./target-device-menu";

const [ZH, EN, KD, KM, MA] = ["zh-CN", "en", "kulo_dispatch", "kulo_memory", "memory_access"] as const;
const SHOW = { showProcess: true };
const liveState = (patch: Partial<LiveStreamState> = {}): LiveStreamState => ({ busy: true, activeTools: [], queuedCount: 0, ...patch});
const toolState = (name: string, meta?: Partial<ToolActionMeta>, patch: Partial<LiveStreamState> = {},) => liveState({
    activeTools: [{ callId: "c1", name, ...(meta ? { actionMeta: { category: "other", labelKey: "", status: "running", ...meta } } : {})}],
    ...patch,
  });

describe("live wait status and tool action labels", () => {
  it.each([[liveState(), ZH, { elapsedSeconds: LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS - 1 }, null, null],
    [liveState(), ZH, { elapsedSeconds: 12 }, "等待模型响应", "（12s）"],
    [liveState(), EN, { elapsedSeconds: 12 }, "Waiting for model", " (12s)"], [
      toolState(KD, undefined, { retrying: { attempt: 2, at: 1234 }, streamingThinking: "r" }),
      ZH, { elapsedSeconds: 30 }, "模型响应异常，正在重试（第 2 次）…", null,],
    [toolState(KD, undefined, { streamingThinking: "r" }), ZH, { elapsedSeconds: 30 }, "正在派发任务…", null],
    [toolState(KD), EN, SHOW, "Dispatching task…", null],
    [liveState({ streamingThinking: "Checking..." }), EN, { elapsedSeconds: 20 }, "Thinking…", null],
    [toolState("kulo_lark_bridge", { labelKey: "kulo_lark_bridge" }), ZH, { showProcess: false }, "正在访问飞书…", null], [
      toolState("web_fetch", { category: "read", labelKey: "web_fetch", targetLabel: "docs.example.com" }),
      EN, SHOW, "Reading webpage · docs.example.com", null,],
    [toolState(`mcp_kulo-brain_${KD}`, { category: "write", labelKey: KD }), ZH, SHOW, "正在派发任务…", null],
    [toolState(`Run mcp_kulo-brain_${KM}`, { labelKey: MA }), EN, SHOW, "Accessing memory…", null],
    [toolState("search_web"), ZH, SHOW, "正在搜索…", null],
  ] as const)("wait status %#", (state, language, opts, label, elapsedSuffix) => {
    expect(resolveLiveWaitStatus(state, { language, ...opts })).toEqual({ label, elapsedSuffix });
  });

  it.each([[KM, { labelKey: MA, status: "running" as const }, true, ZH, "正在访问记忆"],
    [KM, { labelKey: MA, status: "ok" as const }, false, ZH, "访问记忆"],
    [KM, { labelKey: MA, status: "ok" as const }, false, EN, "Accessed memory"],
    ["kulo_tasks", undefined, true, EN, "Checking task status"],
  ] as const)("tool label %#", (name, actionMeta, running, language, want) => {
    expect(resolveToolActionLabel({ name, actionMeta, running, language })).toBe(want);
  });
});

describe("target device retry selection", () => {
  const backup = (over: Partial<PendingSubmissionBackup> = {}): PendingSubmissionBackup => ({
    localMessageId: -1, createdAt: 100, localSequence: 7, outboxScope: "h1::p1",
    topicId: "root", draftKey: "topic:root", rawUserText: "看日志", draftAttachments: [],
    state: "failed", errorCode: "target_device_unavailable", error: "未连接", envelope: {
      type: "chat.send", topicId: "root", content: "看日志",
      requestId: "web:old-1", whenBusy: "steer", targetDeviceId: "device-offline", }, ...over,
  });
  const run = (over: Partial<Parameters<typeof resolveFailedChatRetryEnvelope>[0]> = {}) =>
    resolveFailedChatRetryEnvelope({ backup: backup(), activeTopicId: "root", isProjectTopic: false,
      selectedTargetDeviceId: "", persistedTargetDeviceId: "", ...over,
    });

  it.each([["Auto", "", "web:fresh-auto", undefined], ["online local", "local", "web:fresh-local", "local"]])("builds replacement chat.send for %s", (_l, dev, reqId, expected) => {
    const next = run({ selectedTargetDeviceId: dev, persistedTargetDeviceId: dev, createRequestId: () => reqId});
    expect(next).toEqual({ type: "chat.send", topicId: "root", content: "看日志",
      requestId: reqId, whenBusy: "steer", ...(expected ? { targetDeviceId: expected } : {}), });
    expect("targetDeviceId" in (next ?? {})).toBe(Boolean(expected));
  });

  it.each([["unchanged", { selectedTargetDeviceId: "device-offline", persistedTargetDeviceId: "device-offline" }],
    ["unconfirmed_disconnect", { backup: backup({ state: "unconfirmed_disconnect" }) }],
    ["project topic", { isProjectTopic: true }],
    ["ticket.steer", { backup: backup({ envelope: { type: "ticket.steer", ticketId: "T-1", text: "继续", commandId: "steer:1" }})}],
  ])("returns null for %s", (_l, over) => expect(run(over)).toBeNull());
});

describe("chat submissions, delivery status & WS acknowledgements", () => {
  let localId = -100;
  const send = (requestId: string, content = "存", topicId = "root") => ({
    type: "chat.send" as const, topicId, content, requestId, whenBusy: "steer" as const,
  });
  const bak = (id: string, patch: Partial<PendingSubmissionBackup> = {}): PendingSubmissionBackup => ({
    topicId: "t1", draftKey: "topic:t1", rawUserText: "补", draftAttachments: [],
    state: "sending", localMessageId: --localId, createdAt: 100, envelope: send(id, "补", "t1"), ...patch,
  });
  const rec = (patch: Partial<ReliableOutboxRecord> = {}): ReliableOutboxRecord => ({
    id: "one", scope: "hub", sequence: 1, createdAt: 100, state: "queued",
    attempt: 0, nextAttemptAt: 0, envelope: send("one"), ...patch,
  });
  const uMsg = (id: number, text: string, p?: Partial<ChatDisplayItem>): ChatDisplayItem => ({ id, role: "user", text, ...p});

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("merges, reconciles, projects outbox records, consumes receipts, and trims drafts", () => {
    const p1 = bak("one", { state: "accepted", submissionId: 42 });
    const p2 = bak("two", { state: "unconfirmed_disconnect" });
    const items = mergeChatSubmissions([], [p1, p2], "t1");
    expect(items.map((i) => [i.requestId, i.clientSubmission?.state])) .toEqual([["one", "accepted"], ["two", "unconfirmed_disconnect"]]);
    expect(chatDeliveryLabel(items[0]!)).toBeUndefined();

    const echo = uMsg(99, "补", { submissionId: 42 });
    expect(mergeChatSubmissions([echo], [p1], "t1")).toEqual([echo]);
    expect(reconcileSubmissions([p1], [echo], "t1")).toEqual([]);
    expect(mergeChatSubmissions([echo], [bak("new")], "t1")).toHaveLength(2);
    for (const badId of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const merged = mergeChatSubmissions([uMsg(99, "补", { submissionId: badId })], [bak("b", { submissionId: badId })], "t1");
      expect(merged).toHaveLength(2);
    }

    const failed = bak("f1", { state: "failed", error: "断", createdAt: 100 });
    const srv: ChatDisplayItem[] = [{ id: 20, role: "assistant", text: "答", createdAt: 300 }, uMsg(21, "后", { createdAt: 200 })];
    const merged = mergeChatSubmissions(srv, [failed], "t1");
    expect(merged.map((i) => i.id)).toEqual([failed.localMessageId, 20, 21]);
    expect(chatDeliveryLabel(merged[0]!)).toBe("发送失败：断");
    expect(reconcileSubmissions([p1, p2], [], "t2")).toEqual([p2]);

    const tail = splitChatTimeline(mergeChatSubmissions(
        [{ id: 4, role: "assistant", text: "中" }, uMsg(-8, "一", { delivery: "queued" }), uMsg(-9, "二", { delivery: "paused" })],
        [bak("3")], "t1",),);
    expect([tail.transcript.length, tail.pending.length, chatDeliveryLabel(tail.pending[1]!)]).toEqual([1, 3, "待继续"]);
    const hist = mergeChatHistory([uMsg(1, "旧"), { id: 2, role: "assistant", text: "旧" }],
      [{ id: 2, role: "assistant", text: "新" }, uMsg(-8, "补", { delivery: "queued" })],);
    expect(hist.map((i) => [i.id, i.text])).toEqual([[1, "旧"], [2, "新"], [-8, "补"]]);

    const att = { id: "a1", name: "a.png", mimeType: "image/png", kind: "image" as const, size: 42, url: "/api/uploads/a1"};
    const r = outboxSubmissions(JSON.parse(JSON.stringify([rec({ envelope: { ...send("one"), attachments: [att] } })])))[0]!;
    expect(r.draftAttachments[0]?.attachment).toEqual(att);
    expect(r.draftAttachments[0]?.previewUrl).toBeUndefined();
    expect(chatDeliveryLabel(mergeChatSubmissions([], [r], "root")[0]!)).toBe("待发送");

    const ordered = mergeChatSubmissions([],
      outboxSubmissions([rec({ id: "two", sequence: 2, envelope: send("two", "后") }), rec({ createdAt: 200 })]), "root",);
    const [uncertain, accepted] = outboxSubmissions([rec({ attempt: 1 }),
      rec({ id: "acc", state: "accepted", ack: { submissionId: 42 } }),]);
    expect([ordered.map((i) => i.requestId), uncertain?.state, accepted?.submissionId])
      .toEqual([["one", "two"], "unconfirmed_disconnect", 42]);

    const recs = [rec(), rec({ id: "acc", state: "accepted", envelope: send("acc", "同") }),
      rec({ id: "off", state: "accepted", envelope: send("off", "他", "other") }),
      rec({ id: "cmd", state: "accepted", envelope: { type: "ticket.stop", ticketId: "T1", commandId: "cmd" } }),];
    expect(consumedOutboxReceipts(recs, [uMsg(7, "同", { requestId: "diff" })], "root")).toEqual(["off", "cmd"]);
    expect(consumedOutboxReceipts(recs, [uMsg(7, "同", { requestId: "acc" })], "root")).toEqual(["acc", "off", "cmd"]);
    const steer = outboxSubmissions([rec({ id: "s1",
      envelope: { type: "ticket.steer", ticketId: "T1", text: "补", commandId: "s1" },
      metadata: { topicId: "root", draftKey: "ticket:T1", rawUserText: "补" }, })])[0]!;
    expect([steer.draftKey, mergeChatSubmissions([], [steer], "root"),
      consumePersistedDraft({ a: "原", b: "他" }, "a", "原"), consumePersistedDraft({ a: "原\n补" }, "a", "原"),
    ]).toEqual(["ticket:T1", [], { a: "", b: "他" }, { a: "\n补" }]);
  });

  it("suppresses transient labels, canonicalizes keys, and manages WS ACKs", async () => {
    const t0 = 10_000;
    const item = (state: NonNullable<ChatViewItem["clientSubmission"]>["state"], err?: string): ChatViewItem => ({
      id: -1, role: "user", text: "hi", requestId: "r1", createdAt: t0,
      clientSubmission: { key: "r1", state, error: err }, });
    const labels: [ChatViewItem, boolean, number, string | undefined][] = [
      [item("sending"), true, t0 + TRANSIENT_DELIVERY_DELAY_MS - 1, undefined],
      [item("sending"), true, t0 + TRANSIENT_DELIVERY_DELAY_MS, "发送中"], [item("queued"), false, t0, "待发送"],
      [item("unconfirmed_disconnect"), true, t0, "待确认"], [item("failed", "异"), true, t0, "发送失败：异"],];
    for (const [it, on, now, exp] of labels) expect(visibleChatDeliveryLabel(it, on, now)).toBe(exp);
    const task = bak("c1", { draftKey: "ticket:T1", createdAt: t0,
      envelope: { type: "ticket.steer", ticketId: "T1", text: "继", commandId: "c1" }, });
    expect([visibleTaskSubmissionStatus(task, true, t0 + 300),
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
    const pending = new Map<string, PendingWsAcknowledgement<number>>();
    const onSend = vi.fn();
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
    await expect(mk("m4", "chat.send", 100, () => {
        throw new Error("closed");
      }),).rejects.toThrow("closed");
    expect(pending.size).toBe(0);
  });
});

describe("reliable outbox", () => {
  const live: ReliableOutbox[] = [];
  const scope = "http://kulo.test|hub|dev";
  const msg = (id: string, content = id): ReliableEnvelope => ({
    type: "chat.send", topicId: "t1", content, requestId: id, whenBusy: "steer",
  });
  const disc = () => Object.assign(new Error("断连"), { isDisconnect: true });
  const conf = () => Object.assign(new Error("冲突"), { code: "request_intent_conflict" });
  const ack = (submissionId: number): ReliableOutboxAck => ({ submissionId, topicId: "t1", delivery: "accepted" });
  const ids = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.map((c) => reliableEnvelopeId(c[0] as ReliableEnvelope));
  const refOf = (r: ReliableOutboxRecord) => ({ id: r.id, sequence: r.sequence, scope });
  const flush = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };
  const tick = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  };
  const conn = async (o: ReliableOutbox) => {
    o.setConnected(true);
    await flush();
  };
  const ctrl = (storage = createMemoryOutboxStorage(), patch: Partial<ReliableOutboxOptions> = {}) => {
    const txSpy = vi.fn(async (_e: ReliableEnvelope) => ack(1));
    const outbox = new ReliableOutbox({ storage, scope, transmit: patch.transmit ?? txSpy,
      isTransient: (e) => Boolean(e && typeof e === "object" && "isDisconnect" in e && e.isDisconnect), ...patch,
    });
    live.push(outbox);
    return { outbox, storage, transmit: txSpy };
  };
  const ready = async (s: ReliableOutboxStorage, p?: Partial<ReliableOutboxOptions>) => {
    const c = ctrl(s, p);
    await c.outbox.ready;
    return c;
  };
  const failedRow = async (s: ReliableOutboxStorage, id = "failed") => {
    const r = await s.enqueue(scope, msg(id, "draft"), { rawUserText: "draft" }, Date.now());
    await s.claim(scope, "f", Date.now(), 6000);
    await s.fail(scope, id, "f", "失效", "attachment_not_found", undefined, r.sequence);
    await s.release(scope, "f");
    return (await s.get(scope, id))!;
  };
  const wrap = <K extends keyof ReliableOutboxStorage>(s: ReliableOutboxStorage, k: K,
    fn: (base: (...a: unknown[]) => Promise<unknown>, ...a: unknown[]) => unknown,) => {
    const base = s[k] as (...a: unknown[]) => Promise<unknown>;
    (s as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => fn(base, ...a);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
  });
  afterEach(async () => {
    for (const o of live.splice(0)) o.dispose();
    await flush();
    vi.useRealTimers();
  });

  it.each(["enqueue", "retry"] as const)("preserves committed %s if observers close first", async (op) => {
    const s = createMemoryOutboxStorage();
    const orig = await failedRow(s);
    const [entered, gate] = [deferred<void>(), deferred<void>()];
    let closed = false;
    const close = vi.fn(() => {
      closed = true;
    });
    s.close = close;
    s.subscribe(() => {
      if (closed) throw new DOMException("closed", "InvalidStateError");
    });
    wrap(s, op, async (base, ...a) => {
      entered.resolve();
      await gate.promise;
      return base(...a);
    });
    const { outbox, transmit } = await ready(s, { ownsStorage: true });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const pending = op === "enqueue" ? outbox.enqueue(msg("one")) : outbox.retry(orig.id);
      await entered.promise;
      outbox.dispose();
      await flush();
      gate.resolve();
      const saved = await pending;
      expect([close.mock.calls.length, saved.state, (await s.get(scope, saved.id))?.state,
        spy.mock.calls.length, transmit.mock.calls.length,]).toEqual([1, "queued", "queued", 1, 0]);
    } finally {
      spy.mockRestore();
    }
  });

  it("assigns IDs, strips previews, rejects conflicts & surfaces storage errors", async () => {
    expect([isReliableEnvelope({ type: "ticket.stop", ticketId: "T1" }),
      isReliableEnvelope({ type: "ticket.inspect", ticketId: "T1" }),
      isReliableEnvelope({ type: "schedule.stop", ticketId: "T1" }),]).toEqual([true, false, true]);
    expect(withReliableId({ type: "schedule.delete", ticketId: "T1", commandId: " s1 " })).toMatchObject({ commandId: "s1" });
    const f = withReliableId({ type: "chat.send", topicId: "t1", content: "同" });
    const f2 = withReliableId({ type: "chat.send", topicId: "t1", content: "同" });
    expect([withReliableId(f), reliableEnvelopeId(f) !== reliableEnvelopeId(f2)]).toEqual([f, true]);
    expect(() => withReliableId({ type: "chat.abort" })).toThrow("所属话题");

    const { outbox, storage, transmit } = ctrl();
    const att = { id: "a1", name: "a.png", mimeType: "image/png", size: 2, kind: "image" as const, url: "/api/uploads/a1"};
    const r = await outbox.enqueue(msg("one"), { topicId: "t1", draftKey: "topic:t1", rawUserText: "one", draftAttachments: [
        { localId: "i", status: "ready", kind: "image", name: "a.png", mimeType: "image/png", size: 2, previewUrl: "blob:x", attachment: att },
        { localId: "u", status: "uploading", kind: "file", name: "u", mimeType: "application/octet-stream", size: 5 },],
    });
    expect([(await storage.get(scope, "one"))?.sequence, r.state, r.metadata?.draftAttachments?.length])
      .toEqual([r.sequence, "queued", 1]);
    expect(r.metadata?.draftAttachments?.[0]).not.toHaveProperty("previewUrl");
    expect((await outbox.enqueue(msg("one"))).sequence).toBe(r.sequence);
    const conflicts = [msg("one", "x"), { ...msg("one"), topicId: "t2" },
      { ...msg("one"), attachments: [att] }, { type: "chat.abort" as const, topicId: "t1", requestId: "one" },];
    for (const bad of conflicts) {
      await expect(outbox.enqueue(bad)).rejects.toMatchObject({ code: "request_intent_conflict" });
    }
    expect([(await outbox.enqueue(msg("two"))).sequence > r.sequence, outbox.getError(), transmit.mock.calls.length])
      .toEqual([true, undefined, 0]);

    const fs = createMemoryOutboxStorage();
    fs.enqueue = vi.fn(async () => {
      throw new Error("空间不足");
    });
    const onError = vi.fn();
    const broken = ctrl(fs, { onError });
    broken.outbox.setConnected(true);
    await expect(broken.outbox.enqueue(msg("one"))).rejects.toThrow("空间不足");
    expect([broken.outbox.getError()?.message, onError.mock.calls.length]).toEqual(["空间不足", 1]);
  });

  it.each(["enqueue", "retry", "replace"] as const)("keeps committed %s on projection read error", async (op) => {
    const s = createMemoryOutboxStorage();
    const orig = op === "enqueue" ? undefined : await failedRow(s);
    let fail = false;
    wrap(s, "list", async (base, ...a) => (fail ? Promise.reject(new Error("读取中断")) : base(...a)));
    wrap(s, op === "retry" ? "retry" : "enqueue", async (base, ...a) => {
      const res = await base(...a);
      fail = true;
      return res;
    });
    const { outbox, transmit } = await ready(s);
    const id = op === "enqueue" ? "one" : op === "retry" ? "failed" : "repl";
    const saved = op === "enqueue" ? await outbox.enqueue(msg("one")) : op === "retry" ? await outbox.retry("failed")
      : await outbox.enqueue(msg("repl", "e"), { replacesFailed: refOf(orig!) });
    expect([saved.id, outbox.getError()?.message]).toEqual([id, "读取中断"]);
    if (op === "replace") expect(await s.get(scope, orig!.id)).toBeUndefined();
    fail = false;
    await outbox.refresh();
    await conn(outbox);
    expect([await outbox.waitForAck(id), transmit.mock.calls.length]).toEqual([ack(1), 1]);
  });

  it("handles backoff, FIFO, ACK commit failure & multi-tab leases", async () => {
    const fails = [deferred<ReliableOutboxAck>(), deferred<ReliableOutboxAck>()];
    const tx = vi.fn() .mockImplementationOnce(() => fails[0]!.promise) .mockImplementationOnce(() => fails[1]!.promise)
      .mockResolvedValue(ack(1));
    const { outbox, storage } = ctrl(undefined, { transmit: tx });
    await Promise.all([outbox.enqueue(msg("one")), outbox.enqueue(msg("two"))]);
    await conn(outbox);
    for (const [i, delay] of [[0, 1000], [1, 2000]] as const) {
      outbox.setConnected(false);
      fails[i]!.reject(disc());
      await flush();
      expect(await storage.get(scope, "one")).toMatchObject({ state: "queued", attempt: i + 1, nextAttemptAt: Date.now() + delay });
      await conn(outbox);
      await tick(delay - 1);
      expect(tx).toHaveBeenCalledTimes(i + 1);
      await tick(1);
    }
    expect(ids(tx)).toEqual(["one", "one", "one", "two"]);

    const s2 = createMemoryOutboxStorage();
    const baseAccept = s2.accept;
    s2.accept = vi.fn().mockRejectedValueOnce(new Error("写入中断")).mockImplementation(baseAccept);
    const wire: string[] = [];
    const t2 = vi.fn(async (e: ReliableEnvelope) => {
      wire.push(reliableEnvelopeId(e));
      return ack(wire.length);
    });
    const r1 = await ready(s2, { transmit: t2 });
    await Promise.all([r1.outbox.enqueue(msg("one")), r1.outbox.enqueue(msg("two"))]);
    await conn(r1.outbox);
    expect([wire, r1.outbox.getError()?.message]).toEqual([["one"], "写入中断"]);
    r1.outbox.dispose();
    const r2 = await ready(s2, { transmit: t2 });
    await conn(r2.outbox);
    expect([wire, await r2.outbox.waitForAck("one")]).toEqual([["one", "one", "two"], ack(2)]);

    const sTab = createMemoryOutboxStorage();
    const [oldReq, newReq] = [deferred<ReliableOutboxAck>(), deferred<ReliableOutboxAck>()];
    const [tA, tB] = [ctrl(sTab, { ownerId: "old", transmit: () => oldReq.promise }),
      ctrl(sTab, { ownerId: "new", transmit: async (e) => (reliableEnvelopeId(e) === "one" ? ack(1) : newReq.promise) }),];
    await Promise.all([tA.outbox.enqueue(msg("one")), tA.outbox.enqueue(msg("two"))]);
    await conn(tA.outbox);
    await conn(tB.outbox);
    tA.outbox.setConnected(false);
    await tick(6000);
    oldReq.reject(disc());
    await flush();
    expect([(await sTab.get(scope, "one"))?.state, await sTab.renew(scope, "new", Date.now(), 6000)]).toEqual(["accepted", true]);
    newReq.resolve(ack(2));
    await flush();
    expect(await tB.outbox.waitForAck("two")).toEqual(ack(2));
  });

  it("handles permanent failures, receipts, retired IDs, storage close & failed edits", async () => {
    const tFail = vi.fn().mockRejectedValueOnce(conf()).mockResolvedValue(ack(2));
    const cFail = ctrl(undefined, { transmit: tFail });
    await Promise.all([cFail.outbox.enqueue(msg("one")), cFail.outbox.enqueue(msg("two"))]);
    const waitFail = expect(cFail.outbox.waitForAck("one")).rejects.toMatchObject({ code: "request_intent_conflict" });
    await conn(cFail.outbox);
    await waitFail;
    await tick(120_000);
    expect([cFail.outbox.getSnapshot()[0]?.state, tFail.mock.calls.length]).toEqual(["failed", 2]);
    await cFail.outbox.retry("one");
    await flush();
    expect([ids(tFail), await cFail.outbox.waitForAck("one")]).toEqual([["one", "two", "one"], ack(2)]);

    const sIso = createMemoryOutboxStorage();
    const [a, b] = [ctrl(sIso), ctrl(sIso, { scope: "http://kulo.test|other|d1" })];
    await Promise.all([a.outbox.enqueue(msg("same")), b.outbox.enqueue(msg("same", "other"))]);
    await conn(b.outbox);
    expect([a.outbox.getSnapshot()[0]?.state, b.outbox.getSnapshot()[0]?.state]).toEqual(["queued", "accepted"]);
    await expect(a.outbox.remove("same")).rejects.toThrow("只能移除");
    await expect(a.outbox.retry("missing")).rejects.toMatchObject({ code: "outbox_request_missing" });
    await a.outbox.removeAccepted(["same"]);
    expect([a.outbox.getSnapshot().length, a.outbox.getError()]).toEqual([1, undefined]);

    const sBuf = createMemoryOutboxStorage();
    const pending: Array<() => void> = [];
    const sub = sBuf.subscribe;
    sBuf.subscribe = (fn) => sub((e) => {
      pending.push(() => fn(e));
    });
    const [cBuf, tab] = [ctrl(sBuf, { transmit: vi.fn(async () => {
      throw conf();
    }) }), ctrl(sBuf)];
    const r1 = await cBuf.outbox.enqueue(msg("one"));
    const wake = tab.outbox.waitForAck("one");
    await sBuf.accept(scope, "one", ack(1));
    await sBuf.removeAccepted(scope, ["one"]);
    expect([await cBuf.outbox.waitForAck("one"), await (await ready(sBuf)).outbox.waitForAck("one")]) .toEqual([ack(1), ack(1)]);
    expect((await cBuf.outbox.enqueue(msg("one", "different"))).sequence).toBeGreaterThan(r1.sequence);
    let resolved = false;
    const failed = expect(cBuf.outbox.waitForAck("one").then((v) => {
      resolved = true;
      return v;
    })).rejects.toMatchObject({ code: "request_intent_conflict" });
    await sBuf.accept(scope, "one", ack(1), r1.sequence);
    for (const fn of pending.splice(0)) fn();
    await flush();
    expect([await wake, resolved, (await sBuf.get(scope, "one"))?.state]).toEqual([ack(1), false, "queued"]);
    await conn(cBuf.outbox);
    await failed;
    expect([resolved, cBuf.outbox.getSnapshot()[0]?.state]).toEqual([false, "failed"]);

    const sOwn = createMemoryOutboxStorage();
    const [txGate, closeOwn] = [deferred<ReliableOutboxAck>(), vi.fn()];
    sOwn.close = closeOwn;
    const own = ctrl(sOwn, { ownsStorage: true, transmit: () => txGate.promise });
    await own.outbox.enqueue(msg("one"));
    await conn(own.outbox);
    own.outbox.dispose();
    await flush();
    expect(closeOwn).not.toHaveBeenCalled();
    txGate.resolve(ack(1));
    await flush();
    expect([closeOwn.mock.calls.length, (await sOwn.lookup(scope, "one")).receipt?.ack]).toEqual([1, ack(1)]);

    const sEd = createMemoryOutboxStorage();
    const orig = await failedRow(sEd);
    const ref = refOf(orig);
    const restored = await ready(sEd);
    for (const bad of [{ ...ref, id: "x" }, { ...ref, sequence: orig.sequence + 1 }, { ...ref, scope: "other" }]) {
      await expect(restored.outbox.enqueue(msg("r", "e"), { replacesFailed: bad })).rejects.toMatchObject({ code: "outbox_edit_conflict" });
    }
    const nonClone = (() => {}) as unknown as string;
    await expect(restored.outbox.enqueue(msg("bad", "e"), { replacesFailed: ref, rawUserText: nonClone }))
      .rejects.toMatchObject({ name: "DataCloneError" });
    const events: unknown[] = [];
    sEd.subscribe((e) => events.push(e));
    const race = await Promise.allSettled([
      restored.outbox.enqueue(msg("repl", "edited"), { rawUserText: "edited", replacesFailed: ref }),
      ctrl(sEd).outbox.enqueue(msg("r2", "e"), { replacesFailed: ref }),]);
    expect([race.map((r) => r.status), (await sEd.list(scope)).map((r) => r.id)]).toEqual([["fulfilled", "rejected"], ["repl"]]);
    expect(events).toContainEqual({ scope, removed: { id: orig.id, sequence: orig.sequence } });
    await conn(restored.outbox);
    expect(await restored.outbox.waitForAck("repl")).toEqual(ack(1));
    const orig3 = await failedRow(sEd, "f3");
    await sEd.retry(scope, orig3.id, Date.now());
    await sEd.claim(scope, "other", Date.now(), 6000);
    await expect(ctrl(sEd).outbox.enqueue(msg("r3", "e"), { replacesFailed: refOf(orig3) }))
      .rejects.toMatchObject({ code: "outbox_edit_conflict" });
  });
});
