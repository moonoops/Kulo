import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../test/helpers/react-harness";
import {
  ReliableOutbox, createMemoryOutboxStorage as mem, isReliableEnvelope, reliableEnvelopeId, withReliableId,
  type ReliableEnvelope, type ReliableOutboxAck, type ReliableOutboxOptions, type ReliableOutboxRecord, type ReliableOutboxStorage,
} from "./reliable-outbox";

const live: ReliableOutbox[] = [];
const scope = "http://kulo.test|hub|dev";
const msg = (id: string, content = id): ReliableEnvelope => ({ type: "chat.send", topicId: "t1", content, requestId: id, whenBusy: "steer" });
const disc = () => Object.assign(new Error("断连"), { isDisconnect: true });
const conf = () => Object.assign(new Error("冲突"), { code: "request_intent_conflict" });
const ack = (submissionId: number): ReliableOutboxAck => ({ submissionId, topicId: "t1", delivery: "accepted" });
const ids = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.map((c) => reliableEnvelopeId(c[0] as ReliableEnvelope));
const refOf = (r: ReliableOutboxRecord) => ({ id: r.id, sequence: r.sequence, scope });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const tick = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};
const conn = async (o: ReliableOutbox) => {
  o.setConnected(true);
  await flush();
};
const ctrl = (storage = mem(), patch: Partial<ReliableOutboxOptions> = {}) => {
  const txSpy = vi.fn(async (_e: ReliableEnvelope) => ack(1));
  const outbox = new ReliableOutbox({
    storage, scope, transmit: patch.transmit ?? txSpy,
    isTransient: (e) => Boolean(e && typeof e === "object" && "isDisconnect" in e && e.isDisconnect),
    ...patch,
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
const wrap = <K extends keyof ReliableOutboxStorage>(s: ReliableOutboxStorage, k: K, fn: (base: (...a: unknown[]) => Promise<unknown>, ...a: unknown[]) => unknown) => {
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

describe("reliable outbox", () => {
  it.each(["enqueue", "retry"] as const)("preserves committed %s if observers close first", async (op) => {
    const s = mem();
    const orig = await failedRow(s);
    const [entered, gate] = [deferred<void>(), deferred<void>()];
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
      expect([close.mock.calls.length, saved.state, (await s.get(scope, saved.id))?.state, spy.mock.calls.length, transmit.mock.calls.length]).toEqual([1, "queued", "queued", 1, 0]);
    } finally { spy.mockRestore(); }
  });

  it("assigns IDs, strips previews, rejects conflicts & surfaces storage errors", async () => {
    expect([
      isReliableEnvelope({ type: "ticket.stop", ticketId: "T1" }),
      isReliableEnvelope({ type: "ticket.inspect", ticketId: "T1" }),
      isReliableEnvelope({ type: "schedule.stop", ticketId: "T1" }),
    ]).toEqual([true, false, true]);
    expect(withReliableId({ type: "schedule.delete", ticketId: "T1", commandId: " s1 " })).toMatchObject({ commandId: "s1" });
    const f = withReliableId({ type: "chat.send", topicId: "t1", content: "同" });
    expect([withReliableId(f), reliableEnvelopeId(f) !== reliableEnvelopeId(withReliableId({ type: "chat.send", topicId: "t1", content: "同" }))]).toEqual([f, true]);
    expect(() => withReliableId({ type: "chat.abort" })).toThrow("所属话题");

    const { outbox, storage, transmit } = ctrl();
    const att = { id: "a1", name: "a.png", mimeType: "image/png", size: 2, kind: "image" as const, url: "/api/uploads/a1" };
    const r = await outbox.enqueue(msg("one"), {
      topicId: "t1", draftKey: "topic:t1", rawUserText: "one",
      draftAttachments: [
        { localId: "i", status: "ready", kind: "image", name: "a.png", mimeType: "image/png", size: 2, previewUrl: "blob:x", attachment: att },
        { localId: "u", status: "uploading", kind: "file", name: "u", mimeType: "application/octet-stream", size: 5 },
      ],
    });
    expect([(await storage.get(scope, "one"))?.sequence, r.state, r.metadata?.draftAttachments?.length]).toEqual([r.sequence, "queued", 1]);
    expect(r.metadata?.draftAttachments?.[0]).not.toHaveProperty("previewUrl");
    expect((await outbox.enqueue(msg("one"))).sequence).toBe(r.sequence);
    for (const bad of [msg("one", "x"), { ...msg("one"), topicId: "t2" }, { ...msg("one"), attachments: [att] }, { type: "chat.abort" as const, topicId: "t1", requestId: "one" }]) {
      await expect(outbox.enqueue(bad)).rejects.toMatchObject({ code: "request_intent_conflict" });
    }
    expect([(await outbox.enqueue(msg("two"))).sequence > r.sequence, outbox.getError(), transmit.mock.calls.length]).toEqual([true, undefined, 0]);

    const fs = mem();
    fs.enqueue = vi.fn(async () => { throw new Error("空间不足"); });
    const onError = vi.fn();
    const broken = ctrl(fs, { onError });
    broken.outbox.setConnected(true);
    await expect(broken.outbox.enqueue(msg("one"))).rejects.toThrow("空间不足");
    expect([broken.outbox.getError()?.message, onError.mock.calls.length]).toEqual(["空间不足", 1]);
  });

  it.each(["enqueue", "retry", "replace"] as const)("keeps committed %s on projection read error", async (op) => {
    const s = mem();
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
    const saved = op === "enqueue" ? await outbox.enqueue(msg("one"))
      : op === "retry" ? await outbox.retry("failed")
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
    const tx = vi.fn().mockImplementationOnce(() => fails[0]!.promise).mockImplementationOnce(() => fails[1]!.promise).mockResolvedValue(ack(1));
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

    const s2 = mem();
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

    const sTab = mem();
    const [oldReq, newReq] = [deferred<ReliableOutboxAck>(), deferred<ReliableOutboxAck>()];
    const [tA, tB] = [
      ctrl(sTab, { ownerId: "old", transmit: () => oldReq.promise }),
      ctrl(sTab, { ownerId: "new", transmit: async (e) => (reliableEnvelopeId(e) === "one" ? ack(1) : newReq.promise) }),
    ];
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

    const sIso = mem();
    const [a, b] = [ctrl(sIso), ctrl(sIso, { scope: "http://kulo.test|other|d1" })];
    await Promise.all([a.outbox.enqueue(msg("same")), b.outbox.enqueue(msg("same", "other"))]);
    await conn(b.outbox);
    expect([a.outbox.getSnapshot()[0]?.state, b.outbox.getSnapshot()[0]?.state]).toEqual(["queued", "accepted"]);
    await expect(a.outbox.remove("same")).rejects.toThrow("只能移除");
    await expect(a.outbox.retry("missing")).rejects.toMatchObject({ code: "outbox_request_missing" });
    await a.outbox.removeAccepted(["same"]);
    expect([a.outbox.getSnapshot().length, a.outbox.getError()]).toEqual([1, undefined]);

    const sBuf = mem();
    const pending: Array<() => void> = [];
    const sub = sBuf.subscribe;
    sBuf.subscribe = (fn) => sub((e) => { pending.push(() => fn(e)); });
    const [cBuf, tab] = [ctrl(sBuf, { transmit: vi.fn(async () => { throw conf(); }) }), ctrl(sBuf)];
    const r1 = await cBuf.outbox.enqueue(msg("one"));
    const wake = tab.outbox.waitForAck("one");
    await sBuf.accept(scope, "one", ack(1));
    await sBuf.removeAccepted(scope, ["one"]);
    expect([await cBuf.outbox.waitForAck("one"), await (await ready(sBuf)).outbox.waitForAck("one")]).toEqual([ack(1), ack(1)]);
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

    const sOwn = mem();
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

    const sEd = mem();
    const orig = await failedRow(sEd);
    const ref = refOf(orig);
    const restored = await ready(sEd);
    for (const bad of [{ ...ref, id: "x" }, { ...ref, sequence: orig.sequence + 1 }, { ...ref, scope: "other" }]) {
      await expect(restored.outbox.enqueue(msg("r", "e"), { replacesFailed: bad })).rejects.toMatchObject({ code: "outbox_edit_conflict" });
    }
    await expect(restored.outbox.enqueue(msg("bad", "e"), { replacesFailed: ref, rawUserText: (() => {}) as unknown as string })).rejects.toMatchObject({ name: "DataCloneError" });
    const events: unknown[] = [];
    sEd.subscribe((e) => events.push(e));
    const race = await Promise.allSettled([
      restored.outbox.enqueue(msg("repl", "edited"), { rawUserText: "edited", replacesFailed: ref }),
      ctrl(sEd).outbox.enqueue(msg("r2", "e"), { replacesFailed: ref }),
    ]);
    expect([race.map((r) => r.status), (await sEd.list(scope)).map((r) => r.id)]).toEqual([["fulfilled", "rejected"], ["repl"]]);
    expect(events).toContainEqual({ scope, removed: { id: orig.id, sequence: orig.sequence } });
    await conn(restored.outbox);
    expect(await restored.outbox.waitForAck("repl")).toEqual(ack(1));
    const orig3 = await failedRow(sEd, "f3");
    await sEd.retry(scope, orig3.id, Date.now());
    await sEd.claim(scope, "other", Date.now(), 6000);
    await expect(ctrl(sEd).outbox.enqueue(msg("r3", "e"), { replacesFailed: refOf(orig3) })).rejects.toMatchObject({ code: "outbox_edit_conflict" });
  });
});
