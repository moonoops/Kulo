import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { eq, is, len, mo, rej, thr } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { nextTransientDeliveryRevealMs, TRANSIENT_DELIVERY_DELAY_MS, visibleChatDeliveryLabel, visibleTaskSubmissionStatus } from "./conversation-scene";
import {
  LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS, resolveLiveWaitStatus, resolveToolActionLabel, resolveToolActionStatusLabel,
} from "./live-status";
import * as ro from "./reliable-outbox";
import { resolveFailedChatRetryEnvelope } from "./target-device-menu";

const [ZH, EN, KD, KM, MA] = ["zh-CN", "en", "kulo_dispatch", "kulo_memory", "memory_access"] as const;
const SHOW = { showProcess: true };
const liveState = (p: Partial<P.LiveStreamState> = {}): P.LiveStreamState => ({ busy: true, activeTools: [], queuedCount: 0, ...p });
const toolState = (name: string, meta?: Partial<P.ToolActionMeta>, p: Partial<P.LiveStreamState> = {}) => liveState({
  activeTools: [{ callId: "c1", name, ...(meta ? { actionMeta: { category: "other", labelKey: "", status: "running", ...meta } } : {}) }],
  ...p,
});

describe("live wait status and tool action labels", () => {
  it.each([
    [liveState(), ZH, { elapsedSeconds: LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS - 1 }, null, null],
    [liveState(), ZH, { elapsedSeconds: 12 }, "等待模型响应", "（12s）"],
    [liveState(), EN, { elapsedSeconds: 12 }, "Waiting for model", " (12s)"],
    [toolState(KD, undefined, { retrying: { attempt: 2, at: 1234 }, streamingThinking: "r" }), ZH, { elapsedSeconds: 30 }, "模型响应异常，正在重试（第 2 次）…", null],
    [toolState(KD, undefined, { streamingThinking: "r" }), ZH, { elapsedSeconds: 30 }, "正在派发任务…", null],
    [toolState(KD), EN, SHOW, "Dispatching task…", null],
    [liveState({ streamingThinking: "Checking..." }), EN, { elapsedSeconds: 20 }, "Thinking…", null],
    [toolState("kulo_lark_bridge", { labelKey: "kulo_lark_bridge" }), ZH, { showProcess: false }, "正在访问飞书…", null],
    [toolState("web_fetch", { category: "read", labelKey: "web_fetch", targetLabel: "docs.example.com" }), EN, SHOW, "Reading webpage · docs.example.com", null],
    [toolState(`mcp_kulo-brain_${KD}`, { category: "write", labelKey: KD }), ZH, SHOW, "正在派发任务…", null],
    [toolState(`Run mcp_kulo-brain_${KM}`, { labelKey: MA }), EN, SHOW, "Accessing memory…", null],
    [toolState("search_web"), ZH, SHOW, "正在搜索…", null],
  ] as const)("wait status %#", (state, language, opts, label, elapsedSuffix) => {
    eq(resolveLiveWaitStatus(state, { language, ...opts }), { label, elapsedSuffix });
  });

  it.each([
    [KM, { labelKey: MA, status: "running" as const }, true, ZH, "正在访问记忆"],
    [KM, { labelKey: MA, status: "ok" as const }, false, ZH, "访问记忆"],
    [KM, { labelKey: MA, status: "ok" as const }, false, EN, "Accessed memory"],
    ["kulo_tasks", undefined, true, EN, "Checking task status"],
    ["kulo_report_progress", undefined, true, ZH, "正在汇报进展"],
    ["kulo_present", { labelKey: "kulo_report", status: "ok" as const }, false, EN, "Reported progress"],
    ["kulo_soul_read", undefined, false, ZH, "查阅 SOUL.md"],
    ["kulo_soul_propose", undefined, true, EN, "Proposing SOUL.md changes"],
    ["kulo_projects_read", undefined, true, ZH, "正在查看目录信息"],
    ["kulo_projects_write", undefined, false, EN, "Updated folder details"],
    ["kulo_browser", { labelKey: "browser_devices", status: "running" as const }, true, ZH, "正在查看可用设备"],
    ["kulo_browser", { labelKey: "computer_request_user", status: "running" as const }, true, EN, "Waiting for you in preview"],
    ["kulo_desktop", { labelKey: "request_user", status: "ok" as const }, false, ZH, "等待你在预览中完成操作"],
  ] as const)("tool label %#", (name, actionMeta, running, language, want) => {
    is(resolveToolActionLabel({ name, actionMeta, running, language }), want);
  });

  it("falls back safely on Object.prototype keys in resolveToolActionLabel and resolveToolActionStatusLabel", () => {
    for (const protoKey of ["toString", "constructor", "valueOf", "__proto__"]) {
      is(resolveToolActionLabel({ name: protoKey, language: ZH }), "执行操作");
      is(resolveToolActionLabel({ name: "read", actionMeta: { labelKey: protoKey, status: "ok" }, language: ZH }), "读取文件");
      is(resolveToolActionLabel({ name: protoKey, actionMeta: { labelKey: protoKey, status: "running" }, language: EN }), "Running action");
      is(resolveToolActionStatusLabel(protoKey as never, ZH), null);
    }
  });
});

describe("target device retry selection", () => {
  const backup = (over: Partial<ro.PendingSubmissionBackup> = {}): ro.PendingSubmissionBackup => ({
    localMessageId: -1, createdAt: 100, localSequence: 7, outboxScope: "h1::p1",
    topicId: "root", draftKey: "topic:root", rawUserText: "看日志", draftAttachments: [],
    state: "failed", errorCode: "target_device_unavailable", error: "未连接",
    envelope: { type: "chat.send", topicId: "root", content: "看日志", requestId: "web:old-1", whenBusy: "steer", targetDeviceId: "device-offline" },
    ...over,
  });
  const run = (over: Partial<Parameters<typeof resolveFailedChatRetryEnvelope>[0]> = {}) =>
    resolveFailedChatRetryEnvelope({
      backup: backup(), activeTopicId: "root", isProjectTopic: false,
      selectedTargetDeviceId: "", persistedTargetDeviceId: "", ...over,
    });

  it.each([["Auto", "", "web:fresh-auto", undefined], ["online local", "local", "web:fresh-local", "local"]])(
    "builds replacement chat.send for %s",
    (_l, dev, reqId, expected) => {
      const next = run({ selectedTargetDeviceId: dev, persistedTargetDeviceId: dev, createRequestId: () => reqId });
      eq(next, { type: "chat.send", topicId: "root", content: "看日志", requestId: reqId, whenBusy: "steer", ...(expected ? { targetDeviceId: expected } : {}) });
      is("targetDeviceId" in (next ?? {}), Boolean(expected));
    },
  );

  it.each([
    ["unchanged", { selectedTargetDeviceId: "device-offline", persistedTargetDeviceId: "device-offline" }],
    ["unconfirmed_disconnect", { backup: backup({ state: "unconfirmed_disconnect" }) }],
    ["project topic", { isProjectTopic: true }],
    ["ticket.steer", { backup: backup({ envelope: { type: "ticket.steer", ticketId: "T-1", text: "继续", commandId: "steer:1" } }) }],
  ])("returns null for %s", (_l, over) => is(run(over), null));
});

describe("chat submissions, delivery status & WS acknowledgements", () => {
  let localId = -100;
  const send = (requestId: string, content = "存", topicId = "root") =>
    ({ type: "chat.send" as const, topicId, content, requestId, whenBusy: "steer" as const });
  const bak = (id: string, p: Partial<ro.PendingSubmissionBackup> = {}): ro.PendingSubmissionBackup => ({
    topicId: "t1", draftKey: "topic:t1", rawUserText: "补", draftAttachments: [],
    state: "sending", localMessageId: --localId, createdAt: 100, envelope: send(id, "补", "t1"), ...p,
  });
  const rec = (p: Partial<ro.ReliableOutboxRecord> = {}): ro.ReliableOutboxRecord =>
    ({ id: "one", scope: "hub", sequence: 1, createdAt: 100, state: "queued", attempt: 0, nextAttemptAt: 0, envelope: send("one"), ...p });
  const uMsg = (id: number, text: string, p?: Partial<P.ChatDisplayItem>): P.ChatDisplayItem => ({ id, role: "user", text, ...p });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("preserves only structured group selections in pending and failed bubbles", () => {
    const text = "@Coder @Coder";
    const picked = [{ id: "a", name: "Coder", start: 7, end: 13 }];
    const group = { ...send("one", text, "t1"), workspaceMentions: picked, expectedWorkspaceRevision: 1 };
    const stored = rec({ envelope: group, state: "failed" });
    const [item] = ro.mergeChatSubmissions([], ro.outboxSubmissions([stored]), "t1");
    eq(item?.workspaceMentions, picked);
    const changed = { ...stored, metadata: { rawUserText: "foo " + text } };
    expect(ro.mergeChatSubmissions([], ro.outboxSubmissions([changed]), "t1")[0]).not.toHaveProperty("workspaceMentions");
    expect(ro.mergeChatSubmissions([], [bak("1", { rawUserText: text })], "t1")[0]).not.toHaveProperty("workspaceMentions");
  });

  it("requires editing previously inferred group mentions while retaining identity for late acknowledgement", () => {
    const plain = rec();
    const inferred = { ...send("one", "@Coder"), workspaceMentions: [{ id: "agent", name: "Coder", start: 0, end: 6 }] };
    const direct = rec({ envelope: inferred });
    const group = rec({ envelope: { ...inferred, topicId: "t1", expectedWorkspaceRevision: 1 } });
    const acked = { ...group, state: "accepted" as const };
    is(ro.migrateOutboxMentions(plain), plain);
    is(ro.migrateOutboxMentions(acked), acked);
    expect(ro.migrateOutboxMentions(direct).envelope).not.toHaveProperty("workspaceMentions");
    const migrated = ro.migrateOutboxMentions({ ...group, attempt: 1, state: "sending" });
    is(migrated.envelope, group.envelope);
    is(migrated.state, "failed");
    is(migrated.errorCode, ro.legacyMentionCode);
    is(ro.migrateOutboxMentions(migrated), migrated);
    expect(ro.outboxSubmissions([migrated])[0]?.envelope).toMatchObject({ workspaceMentions: undefined });
    eq(ro.consumedOutboxReceipts([migrated], [uMsg(2, "@Coder", { requestId: "one" })], "t1"), ["one"]);
  });

  it("merges, reconciles, projects outbox records, consumes receipts, trims drafts", () => {
    const p1 = bak("one", { state: "accepted", submissionId: 42 }), p2 = bak("two", { state: "unconfirmed_disconnect" });
    const items = ro.mergeChatSubmissions([], [p1, p2], "t1");
    eq(items.map((i) => [i.requestId, i.clientSubmission?.state]), [["one", "accepted"], ["two", "unconfirmed_disconnect"]]);
    is(ro.chatDeliveryLabel(items[0]!), undefined);

    const echo = uMsg(99, "补", { submissionId: 42 });
    eq(ro.mergeChatSubmissions([echo], [p1], "t1"), [{ ...echo, requestId: "one" }]);
    eq(ro.reconcileSubmissions([p1], [echo], "t1"), []);
    len(ro.mergeChatSubmissions([echo], [bak("new")], "t1"), 2);
    for (const badId of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      len(ro.mergeChatSubmissions([uMsg(99, "补", { submissionId: badId })], [bak("b", { submissionId: badId })], "t1"), 2);
    }

    const failed = bak("f1", { state: "failed", error: "断", createdAt: 100 });
    const late = uMsg(81, "回显", { requestId: "f1" });
    eq(ro.mergeChatSubmissions([late], [failed], "t1"), [late]);
    eq(ro.reconcileSubmissions([failed], [late], "t1"), []);
    const srv: P.ChatDisplayItem[] = [{ id: 20, role: "assistant", text: "答", createdAt: 300 }, uMsg(21, "后", { createdAt: 200 })];
    const merged = ro.mergeChatSubmissions(srv, [failed], "t1");
    eq(merged.map((i) => i.id), [failed.localMessageId, 20, 21]);
    is(ro.chatDeliveryLabel(merged[0]!), "发送失败：断");
    eq(ro.reconcileSubmissions([p1, p2], [], "t2"), [p1, p2]);

    const tail = ro.splitChatTimeline(ro.mergeChatSubmissions(
      [{ id: 4, role: "assistant", text: "中" }, uMsg(-8, "一", { delivery: "queued" }), uMsg(-9, "二", { delivery: "paused" })],
      [bak("3")], "t1",
    ));
    eq([tail.transcript.length, tail.pending.length, ro.chatDeliveryLabel(tail.pending[1]!)], [1, 3, "待继续"]);
    eq(ro.mergeChatHistory([uMsg(1, "旧"), { id: 2, role: "assistant", text: "旧" }],
      [{ id: 2, role: "assistant", text: "新" }, uMsg(-8, "补", { delivery: "queued" })]).map((i) => [i.id, i.text]),
      [[1, "旧"], [2, "新"], [-8, "补"]]);

    const att = { id: "a1", name: "a.png", mimeType: "image/png", kind: "image" as const, size: 42, url: "/api/uploads/a1" };
    const r = ro.outboxSubmissions(JSON.parse(JSON.stringify([rec({ envelope: { ...send("one"), attachments: [att] } })])))[0]!;
    eq(r.draftAttachments[0]?.attachment, att);
    is(r.draftAttachments[0]?.previewUrl, undefined);
    is(ro.chatDeliveryLabel(ro.mergeChatSubmissions([], [r], "root")[0]!), "待发送");

    const ordered = ro.mergeChatSubmissions([], ro.outboxSubmissions([rec({ id: "two", sequence: 2, envelope: send("two", "后") }), rec({ createdAt: 200 })]), "root");
    const [uncertain, accepted] = ro.outboxSubmissions([rec({ attempt: 1 }), rec({ id: "acc", state: "accepted", ack: { submissionId: 42 } })]);
    eq([ordered.map((i) => i.requestId), uncertain?.state, accepted?.submissionId], [["one", "two"], "unconfirmed_disconnect", 42]);

    const recs = [
      rec(), rec({ id: "acc", state: "accepted", envelope: send("acc", "同") }),
      rec({ id: "off", state: "accepted", envelope: send("off", "他", "other") }),
      rec({ id: "cmd", state: "accepted", envelope: { type: "ticket.stop", ticketId: "T1", commandId: "cmd" } }),
    ];
    eq(ro.consumedOutboxReceipts(recs, [uMsg(7, "同", { requestId: "diff" })], "root"), ["cmd"]);
    eq(ro.consumedOutboxReceipts(recs, [uMsg(7, "同", { requestId: "acc" })], "root"), ["acc", "cmd"]);
    const steer = ro.outboxSubmissions([rec({
      id: "s1", envelope: { type: "ticket.steer", ticketId: "T1", text: "补", commandId: "s1" },
      metadata: { topicId: "root", draftKey: "ticket:T1", rawUserText: "补" },
    })])[0]!;
    eq([steer.draftKey, ro.mergeChatSubmissions([], [steer], "root"),
      ro.consumePersistedDraft({ a: "原", b: "他" }, "a", "原"), ro.consumePersistedDraft({ a: "原\n补" }, "a", "原")],
      ["ticket:T1", [], { a: "", b: "他" }, { a: "\n补" }]);
  });

  it("suppresses transient labels, canonicalizes keys, manages WS ACKs", async () => {
    const t0 = 10_000;
    const item = (state: NonNullable<ro.ChatViewItem["clientSubmission"]>["state"], err?: string): ro.ChatViewItem =>
      ({ id: -1, role: "user", text: "hi", requestId: "r1", createdAt: t0, clientSubmission: { key: "r1", state, error: err } });
    for (const [it, on, now, exp] of [
      [item("sending"), true, t0 + TRANSIENT_DELIVERY_DELAY_MS - 1, undefined],
      [item("sending"), true, t0 + TRANSIENT_DELIVERY_DELAY_MS, "发送中"], [item("queued"), false, t0, "待发送"],
      [item("unconfirmed_disconnect"), true, t0, "待确认"], [item("failed", "异"), true, t0, "发送失败：异"],
    ] as [ro.ChatViewItem, boolean, number, string | undefined][]) is(visibleChatDeliveryLabel(it, on, now), exp);

    const task = bak("c1", { draftKey: "ticket:T1", createdAt: t0, envelope: { type: "ticket.steer", ticketId: "T1", text: "继", commandId: "c1" } });
    eq([
      visibleTaskSubmissionStatus(task, true, t0 + 300),
      visibleTaskSubmissionStatus(task, true, t0 + TRANSIENT_DELIVERY_DELAY_MS),
      nextTransientDeliveryRevealMs([{ state: "sending", createdAt: t0 - 400 }, { state: "queued", createdAt: t0 - 1200 }], true, t0),
      nextTransientDeliveryRevealMs([{ state: "queued", createdAt: t0 }], false, t0),
    ], [undefined, "发送中", TRANSIENT_DELIVERY_DELAY_MS - 1200, undefined]);

    is(ro.deliveryIntentKey({ type: "ticket.stop", ticketId: "T1", reason: "停", commandId: "1" }),
      ro.deliveryIntentKey({ reason: "停", ticketId: "T1", type: "ticket.stop", commandId: "2" }));
    expect(ro.deliveryIntentKey({ type: "schedule.stop", ticketId: "T1" }))
      .not.toBe(ro.deliveryIntentKey({ type: "schedule.delete", ticketId: "T1" }));
    let v = 0;
    vi.stubGlobal("crypto", { getRandomValues: (b: Uint8Array) => b.fill(++v) });
    const id1 = ro.newDeliveryId("web");
    eq([/^web:[a-f0-9]{32}$/.test(id1), ro.newDeliveryId("web") !== id1], [true, true]);

    vi.useFakeTimers();
    const pending = new Map<string, ro.PendingWsAcknowledgement<number>>(), onSend = vi.fn();
    const mk = (id: string, kind: P.ClientToHubMessage["type"], ms = 100, s: () => void = onSend) =>
      ro.sendWithAcknowledgement(pending, id, kind, s, () => new Error("待确认"), ms);
    const p1 = mk("m1", "chat.send");
    eq([mk("m1", "chat.send") === p1, onSend.mock.calls.length], [true, 1]);
    await rej(mk("m1", "chat.retry"), "另一项请求");
    pending.get("m1")!.resolve(42);
    is(await p1, 42);
    const [p2, p3] = [mk("m2", "chat.send", 100), mk("m3", "chat.send", 500)];
    const rejP2 = rej(p2, "待确认");
    await vi.advanceTimersByTimeAsync(100);
    await rejP2;
    eq([...pending.keys()], ["m3"]);
    pending.get("m3")!.resolve(7);
    is(await p3, 7);
    await rej(mk("m4", "chat.send", 100, () => { throw new Error("closed"); }), "closed");
    is(pending.size, 0);
  });
});

describe("reliable outbox", () => {
  const live: ro.ReliableOutbox[] = [], scope = "http://kulo.test|hub|dev";
  const msg = (id: string, content = id): ro.ReliableEnvelope => ({ type: "chat.send", topicId: "t1", content, requestId: id, whenBusy: "steer" });
  const disc = () => Object.assign(new Error("断连"), { isDisconnect: true });
  const conf = () => Object.assign(new Error("冲突"), { code: "request_intent_conflict" });
  const ack = (submissionId: number): ro.ReliableOutboxAck => ({ submissionId, topicId: "t1", delivery: "accepted" });
  const ids = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.map((c) => ro.reliableEnvelopeId(c[0] as ro.ReliableEnvelope));
  const refOf = (r: ro.ReliableOutboxRecord) => ({ id: r.id, sequence: r.sequence, scope });
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  const tick = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  };
  const conn = async (o: ro.ReliableOutbox) => {
    o.setConnected(true);
    await flush();
  };
  const ctrl = (storage = ro.createMemoryOutboxStorage(), patch: Partial<ro.ReliableOutboxOptions> = {}) => {
    const transmit = vi.fn(async (_e: ro.ReliableEnvelope) => ack(1));
    const outbox = new ro.ReliableOutbox({
      storage, scope, transmit: patch.transmit ?? transmit,
      isTransient: (e) => Boolean(e && typeof e === "object" && "isDisconnect" in e && e.isDisconnect), ...patch,
    });
    live.push(outbox);
    return { outbox, storage, transmit };
  };
  const ready = async (s: ro.ReliableOutboxStorage, p?: Partial<ro.ReliableOutboxOptions>) => {
    const c = ctrl(s, p);
    await c.outbox.ready;
    return c;
  };
  const failedRow = async (s: ro.ReliableOutboxStorage, id = "failed") => {
    const r = await s.enqueue(scope, msg(id, "draft"), { rawUserText: "draft" }, Date.now());
    await s.claim(scope, "f", Date.now(), 6000);
    await s.fail(scope, id, "f", "失效", "attachment_not_found", undefined, r.sequence);
    await s.release(scope, "f");
    return (await s.get(scope, id))!;
  };
  it("does not discard a replacement that reused the failed message id while confirmation was open", async () => {
    const storage = ro.createMemoryOutboxStorage();
    const original = await failedRow(storage);
    const { outbox } = await ready(storage);
    await outbox.remove(original.id, original.sequence);
    await outbox.remove(original.id, original.sequence); // Another tab already removed this copy.
    const replacement = await failedRow(storage, original.id);
    await expect(outbox.remove(original.id, original.sequence)).rejects.toMatchObject({ code: "outbox_remove_conflict" });
    eq(await storage.get(scope, original.id), replacement);
    is(outbox.getError(), undefined);
  });

  it("reports a failed local removal to the caller without blocking delivery or leaving a global alert", async () => {
    const storage = ro.createMemoryOutboxStorage();
    const failed = await failedRow(storage);
    const onError = vi.fn();
    const { outbox } = await ready(storage, { onError });
    vi.spyOn(storage, "remove").mockRejectedValueOnce(new Error("写入失败"));
    await rej(outbox.remove(failed.id, failed.sequence), "写入失败");
    eq(outbox.getSnapshot(), [failed]);
    expect(onError).not.toHaveBeenCalled();
    is(outbox.getError(), undefined);
    await outbox.remove(failed.id, failed.sequence);
    eq(outbox.getSnapshot(), []);
    is(outbox.getError(), undefined);
  });

  it("persists late success for the exact failed send, never a different request or a queued-only echo", async () => {
    const storage = ro.createMemoryOutboxStorage();
    const failed = await failedRow(storage);
    const { outbox } = await ready(storage);
    const echo = { role: "user" as const, text: "draft", requestId: failed.id, id: 91 };
    const receipts = (m: P.ChatDisplayItem) => ro.consumedOutboxReceipts(outbox.getSnapshot(), [m], "t1");
    eq(receipts({ ...echo, id: -3, delivery: "queued" }), []);
    eq(receipts({ ...echo, requestId: "other" }), []);
    eq(receipts(echo), [failed.id]);
    await outbox.consumeEchoes([failed]);
    eq(outbox.getSnapshot(), []);
    eq(await outbox.waitForAck(failed.id), { topicId: "t1" });
    const replacement = await failedRow(storage);
    await outbox.consumeEchoes([failed]);
    eq(await storage.get(scope, failed.id), replacement);
  });

  const wrap = <K extends keyof ro.ReliableOutboxStorage>(s: ro.ReliableOutboxStorage, k: K,
    fn: (base: (...a: unknown[]) => Promise<unknown>, ...a: unknown[]) => unknown) => {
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
    const s = ro.createMemoryOutboxStorage(), orig = await failedRow(s), [entered, gate] = [deferred<void>(), deferred<void>()];
    let closed = false;
    const close = vi.fn(() => { closed = true; });
    s.close = close;
    s.subscribe(() => { if (closed) throw new DOMException("closed", "InvalidStateError"); });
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
      eq([close.mock.calls.length, saved.state, (await s.get(scope, saved.id))?.state, spy.mock.calls.length, transmit.mock.calls.length],
        [1, "queued", "queued", 1, 0]);
    } finally {
      spy.mockRestore();
    }
  });

  it("assigns IDs, strips previews, rejects conflicts & surfaces errors", async () => {
    eq([ro.isReliableEnvelope({ type: "ticket.stop", ticketId: "T1" }), ro.isReliableEnvelope({ type: "ticket.inspect", ticketId: "T1" }),
      ro.isReliableEnvelope({ type: "schedule.stop", ticketId: "T1" })], [true, false, true]);
    mo(ro.withReliableId({ type: "schedule.delete", ticketId: "T1", commandId: " s1 " }), { commandId: "s1" });
    const f = ro.withReliableId({ type: "chat.send", topicId: "t1", content: "同" }), f2 = ro.withReliableId({ type: "chat.send", topicId: "t1", content: "同" });
    eq([ro.withReliableId(f), ro.reliableEnvelopeId(f) !== ro.reliableEnvelopeId(f2)], [f, true]);
    thr(() => ro.withReliableId({ type: "chat.abort" }), "所属话题");

    const { outbox, storage, transmit } = ctrl();
    const att = { id: "a1", name: "a.png", mimeType: "image/png", size: 2, kind: "image" as const, url: "/api/uploads/a1" };
    const r = await outbox.enqueue(msg("one"), {
      topicId: "t1", draftKey: "topic:t1", rawUserText: "one",
      draftAttachments: [
        { localId: "i", status: "ready", kind: "image", name: "a.png", mimeType: "image/png", size: 2, previewUrl: "blob:x", attachment: att },
        { localId: "u", status: "uploading", kind: "file", name: "u", mimeType: "application/octet-stream", size: 5 },
      ],
    });
    eq([(await storage.get(scope, "one"))?.sequence, r.state, r.metadata?.draftAttachments?.length], [r.sequence, "queued", 1]);
    expect(r.metadata?.draftAttachments?.[0]).not.toHaveProperty("previewUrl");
    is((await outbox.enqueue(msg("one"))).sequence, r.sequence);
    for (const bad of [msg("one", "x"), { ...msg("one"), topicId: "t2" }, { ...msg("one"), attachments: [att] }, { type: "chat.abort" as const, topicId: "t1", requestId: "one" }]) {
      await expect(outbox.enqueue(bad)).rejects.toMatchObject({ code: "request_intent_conflict" });
    }
    eq([(await outbox.enqueue(msg("two"))).sequence > r.sequence, outbox.getError(), transmit.mock.calls.length], [true, undefined, 0]);

    const fs = ro.createMemoryOutboxStorage();
    fs.enqueue = vi.fn(async () => { throw new Error("空间不足"); });
    const onError = vi.fn(), broken = ctrl(fs, { onError });
    broken.outbox.setConnected(true);
    await rej(broken.outbox.enqueue(msg("one")), "空间不足");
    eq([broken.outbox.getError()?.message, onError.mock.calls.length], ["空间不足", 1]);
  });

  it.each(["enqueue", "retry", "replace"] as const)("keeps committed %s on projection error", async (op) => {
    const s = ro.createMemoryOutboxStorage(), orig = op === "enqueue" ? undefined : await failedRow(s);
    let fail = false;
    wrap(s, "list", async (base, ...a) => (fail ? Promise.reject(new Error("读取中断")) : base(...a)));
    wrap(s, op === "retry" ? "retry" : "enqueue", async (base, ...a) => {
      const res = await base(...a);
      fail = true;
      return res;
    });
    const { outbox, transmit } = await ready(s), id = op === "enqueue" ? "one" : op === "retry" ? "failed" : "repl";
    const saved = op === "enqueue" ? await outbox.enqueue(msg("one")) : op === "retry" ? await outbox.retry("failed")
      : await outbox.enqueue(msg("repl", "e"), { replacesFailed: refOf(orig!) });
    eq([saved.id, outbox.getError()?.message], [id, "读取中断"]);
    if (op === "replace") is(await s.get(scope, orig!.id), undefined);
    fail = false;
    await outbox.refresh();
    await conn(outbox);
    eq([await outbox.waitForAck(id), transmit.mock.calls.length], [ack(1), 1]);
  });

  it("handles backoff, FIFO, ACK commit failure & multi-tab leases", async () => {
    const fails = [deferred<ro.ReliableOutboxAck>(), deferred<ro.ReliableOutboxAck>()];
    const tx = vi.fn().mockImplementationOnce(() => fails[0]!.promise).mockImplementationOnce(() => fails[1]!.promise).mockResolvedValue(ack(1));
    const { outbox, storage } = ctrl(undefined, { transmit: tx });
    await Promise.all([outbox.enqueue(msg("one")), outbox.enqueue(msg("two"))]);
    await conn(outbox);
    for (const [i, delay] of [[0, 1000], [1, 2000]] as const) {
      outbox.setConnected(false);
      fails[i]!.reject(disc());
      await flush();
      mo((await storage.get(scope, "one"))!, { state: "queued", attempt: i + 1, nextAttemptAt: Date.now() + delay });
      await conn(outbox);
      await tick(delay - 1);
      expect(tx).toHaveBeenCalledTimes(i + 1);
      await tick(1);
    }
    eq(ids(tx), ["one", "one", "one", "two"]);

    const s2 = ro.createMemoryOutboxStorage(), baseAccept = s2.accept;
    s2.accept = vi.fn().mockRejectedValueOnce(new Error("写入中断")).mockImplementation(baseAccept);
    const wire: string[] = [];
    const t2 = vi.fn(async (e: ro.ReliableEnvelope) => {
      wire.push(ro.reliableEnvelopeId(e));
      return ack(wire.length);
    });
    const r1 = await ready(s2, { transmit: t2 });
    await Promise.all([r1.outbox.enqueue(msg("one")), r1.outbox.enqueue(msg("two"))]);
    await conn(r1.outbox);
    eq([wire, r1.outbox.getError()?.message], [["one"], "写入中断"]);
    r1.outbox.dispose();
    const r2 = await ready(s2, { transmit: t2 });
    await conn(r2.outbox);
    eq([wire, await r2.outbox.waitForAck("one")], [["one", "one", "two"], ack(2)]);

    const sTab = ro.createMemoryOutboxStorage(), [oldReq, newReq] = [deferred<ro.ReliableOutboxAck>(), deferred<ro.ReliableOutboxAck>()];
    const [tA, tB] = [
      ctrl(sTab, { ownerId: "old", transmit: () => oldReq.promise }),
      ctrl(sTab, { ownerId: "new", transmit: async (e) => (ro.reliableEnvelopeId(e) === "one" ? ack(1) : newReq.promise) }),
    ];
    await Promise.all([tA.outbox.enqueue(msg("one")), tA.outbox.enqueue(msg("two"))]);
    await conn(tA.outbox);
    await conn(tB.outbox);
    tA.outbox.setConnected(false);
    await tick(6000);
    oldReq.reject(disc());
    await flush();
    eq([(await sTab.get(scope, "one"))?.state, await sTab.renew(scope, "new", Date.now(), 6000)], ["accepted", true]);
    newReq.resolve(ack(2));
    await flush();
    eq(await tB.outbox.waitForAck("two"), ack(2));
  });

  it("handles permanent failures, receipts, retired IDs, close & failed edits", async () => {
    const tFail = vi.fn().mockRejectedValueOnce(conf()).mockResolvedValue(ack(2)), cFail = ctrl(undefined, { transmit: tFail });
    await Promise.all([cFail.outbox.enqueue(msg("one")), cFail.outbox.enqueue(msg("two"))]);
    const waitFail = expect(cFail.outbox.waitForAck("one")).rejects.toMatchObject({ code: "request_intent_conflict" });
    await conn(cFail.outbox);
    await waitFail;
    await tick(120_000);
    eq([cFail.outbox.getSnapshot()[0]?.state, tFail.mock.calls.length], ["failed", 2]);
    await cFail.outbox.retry("one");
    await flush();
    eq([ids(tFail), await cFail.outbox.waitForAck("one")], [["one", "two", "one"], ack(2)]);

    const sIso = ro.createMemoryOutboxStorage(), [a, b] = [ctrl(sIso), ctrl(sIso, { scope: "http://kulo.test|other|d1" })];
    await Promise.all([a.outbox.enqueue(msg("same")), b.outbox.enqueue(msg("same", "other"))]);
    await conn(b.outbox);
    eq([a.outbox.getSnapshot()[0]?.state, b.outbox.getSnapshot()[0]?.state], ["queued", "accepted"]);
    await rej(a.outbox.remove("same"), "只能移除");
    await expect(a.outbox.retry("missing")).rejects.toMatchObject({ code: "outbox_request_missing" });
    await a.outbox.removeAccepted(["same"]);
    eq([a.outbox.getSnapshot().length, a.outbox.getError()], [1, undefined]);

    const sBuf = ro.createMemoryOutboxStorage(), pending: Array<() => void> = [], sub = sBuf.subscribe;
    sBuf.subscribe = (fn) => sub((e) => pending.push(() => fn(e)));
    const [cBuf, tab] = [ctrl(sBuf, { transmit: vi.fn(async () => { throw conf(); }) }), ctrl(sBuf)];
    const r1 = await cBuf.outbox.enqueue(msg("one")), wake = tab.outbox.waitForAck("one");
    await sBuf.accept(scope, "one", ack(1));
    await sBuf.removeAccepted(scope, ["one"]);
    eq([await cBuf.outbox.waitForAck("one"), await (await ready(sBuf)).outbox.waitForAck("one")], [ack(1), ack(1)]);
    is((await cBuf.outbox.enqueue(msg("one", "different"))).sequence > r1.sequence, true);
    let resolved = false;
    const failed = expect(cBuf.outbox.waitForAck("one").then((v) => {
      resolved = true;
      return v;
    })).rejects.toMatchObject({ code: "request_intent_conflict" });
    await sBuf.accept(scope, "one", ack(1), r1.sequence);
    for (const fn of pending.splice(0)) fn();
    await flush();
    eq([await wake, resolved, (await sBuf.get(scope, "one"))?.state], [ack(1), false, "queued"]);
    await conn(cBuf.outbox);
    await failed;
    eq([resolved, cBuf.outbox.getSnapshot()[0]?.state], [false, "failed"]);

    const sOwn = ro.createMemoryOutboxStorage(), [txGate, closeOwn] = [deferred<ro.ReliableOutboxAck>(), vi.fn()];
    sOwn.close = closeOwn;
    const own = ctrl(sOwn, { ownsStorage: true, transmit: () => txGate.promise });
    await own.outbox.enqueue(msg("one"));
    await conn(own.outbox);
    own.outbox.dispose();
    await flush();
    expect(closeOwn).not.toHaveBeenCalled();
    txGate.resolve(ack(1));
    await flush();
    eq([closeOwn.mock.calls.length, (await sOwn.lookup(scope, "one")).receipt?.ack], [1, ack(1)]);

    const sEd = ro.createMemoryOutboxStorage(), orig = await failedRow(sEd), ref = refOf(orig), restored = await ready(sEd);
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
      ctrl(sEd).outbox.enqueue(msg("r2", "e"), { replacesFailed: ref }),
    ]);
    eq([race.map((r) => r.status), (await sEd.list(scope)).map((r) => r.id)], [["fulfilled", "rejected"], ["repl"]]);
    expect(events).toContainEqual({ scope, removed: { id: orig.id, sequence: orig.sequence } });
    await conn(restored.outbox);
    eq(await restored.outbox.waitForAck("repl"), ack(1));
    const orig3 = await failedRow(sEd, "f3");
    await sEd.retry(scope, orig3.id, Date.now());
    await sEd.claim(scope, "other", Date.now(), 6000);
    await expect(ctrl(sEd).outbox.enqueue(msg("r3", "e"), { replacesFailed: refOf(orig3) }))
      .rejects.toMatchObject({ code: "outbox_edit_conflict" });
  });
});
