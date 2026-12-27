import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defaultQuietHours, type EffectiveQuietHours } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { CheckBackRuntime } from "../packages/hub/src/check-back-runtime.js";
import { computeNextMainCheckinRunAt, KuloMainCheckinsDoc } from "../packages/hub/src/recurring-calendar.js";
import { affectedScheduleCount, quietConflict, scheduleWarning } from "../packages/hub/src/schedule-quiet.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { scheduleCheckBackInTx, WorkContinuityDoc } from "../packages/hub/src/work-continuity.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const strict: EffectiveQuietHours = { ...defaultQuietHours("UTC"), mode: "strict" };
const smart = defaultQuietHours("UTC");
const daily = (hour: number, timezone = "UTC") => ({ kind: "daily" as const, hour, minute: 0, timezone });
const at = (day: number, hour: number, minute = 0) => Date.UTC(2027, 0, day, hour, minute);
const denied = { status: 409, code: "schedule_quiet_conflict", message: expect.stringContaining("绝不打扰") };

afterEach(() => vi.useRealTimers());

async function setup(qh: EffectiveQuietHours = strict) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(1, 19));
  const { hub, scripted } = await createHubFixture({ fallback: "已核实。", enableLocalEnv: true });
  const change = (rule: EffectiveQuietHours) => hub.harness.commit(async tx => {
    (await tx.doc(AssistantDoc)).quietHours = rule;
    return affectedScheduleCount(tx, rule);
  }, BG);
  await change(qh);
  const cid = Number(hub.rootConversation.id);
  const create = (hour: number, enabled = true) => hub.mainCheckins.create({
    topicId: "root", boundConversationId: cid, domain: "general", title: "出门提醒", instruction: "叫我出门",
    schedule: daily(hour), enabled,
  });
  const row = async (sourceId: string) => (await hub.ongoingTasks.list()).tasks.find(t => t.sourceId === sourceId)!;
  const act = async (sourceId: string, action: "pause" | "resume" | "reschedule", extras?: { time?: string; at?: number }) => {
    const { id, version } = await row(sourceId);
    return hub.ongoingTasks.act({ id, version, action, ...extras });
  };
  return { hub, scripted, cid, change, create, row, act };
}

it("rejects 07:00, accepts the exact end, keeps a disabled draft, and rolls back conflicting edits and resume", async () => {
  const { hub, cid, create, row, act, change } = await setup();
  await expect(create(7)).rejects.toMatchObject(denied);
  expect(await hub.mainCheckins.list()).toEqual([]);
  const draft = await create(7, false);
  await expect(hub.mainCheckins.resume(draft.id)).rejects.toMatchObject(denied);
  expect(await hub.mainCheckins.get(draft.id)).toMatchObject({ enabled: false, version: draft.version });
  const ok = await create(8);
  expect(ok.nextRunAt).toBe(at(2, 8));
  expect(ok.quietWarning).toBeUndefined();
  await expect(hub.mainCheckins.update(ok.id, { schedule: daily(8, "Europe/Paris") })).rejects.toMatchObject(denied);
  await expect(hub.mainCheckins.adjustNext(ok.id, {
    version: ok.version, nextRunAt: ok.nextRunAt!, conversationId: cid,
  }, at(2, 7))).rejects.toMatchObject(denied);
  await expect(act(ok.id, "reschedule", { time: "07:00" })).rejects.toMatchObject(denied);
  expect(await hub.mainCheckins.get(ok.id)).toEqual(ok);
  expect(await change(smart)).toBe(0);
  const moved = await hub.mainCheckins.update(ok.id, { schedule: daily(7) });
  expect(moved?.quietWarning).toMatch(/07:00.*可能静默/);
  expect(await change(strict)).toBe(1);
  expect((await row(ok.id)).quietWarning).toContain("不会发出通知");
  await act(ok.id, "pause");
  await expect(act(ok.id, "resume")).rejects.toMatchObject(denied);
  await change({ ...strict, enabled: false });
  await act(ok.id, "resume");
  expect((await row(ok.id)).quietWarning).toBeUndefined();
});

it("checks later occurrences in each timezone, actual DST transition instants, cron, expiry and short intervals", () => {
  const zim = daily(3, "America/New_York");
  const initial = computeNextMainCheckinRunAt(zim, at(1, 12));
  expect(initial).toBe(at(2, 8));
  expect(quietConflict(strict, { at: initial, schedule: zim })).toEqual({
    partial: true, first: Date.UTC(2027, 2, 14, 7),
  });
  expect(quietConflict(strict, { at: initial, schedule: zim, expiresAt: Date.UTC(2027, 2, 1) })).toBeNull();
  const gap = { ...zim, hour: 2, minute: 30 };
  expect(computeNextMainCheckinRunAt(gap, Date.UTC(2027, 2, 14, 4))).toBe(Date.UTC(2027, 2, 14, 7));
  expect(quietConflict(strict, { at: at(3, 9), schedule: { kind: "weekly", timezone: "UTC", hour: 9, minute: 0, daysOfWeek: [0, 5] } })).toBeNull();
  const cron = { kind: "cron" as const, timezone: "UTC", expr: "0 7,15 * * *" };
  expect(scheduleWarning(smart, { at: at(2, 15), schedule: cron })).toMatch(/部分提醒.*07:00.*智能/);
  expect(quietConflict(strict, { at: at(2, 22, 59), schedule: { kind: "interval", everySeconds: 1 } })).toEqual({
    partial: true, first: at(2, 23),
  });
  expect(quietConflict({ ...strict, timezone: "Asia/Shanghai" }, { at: at(2, 7) })).toBeNull();
  expect(quietConflict(strict, { at: at(2, 7) })?.first).toBe(at(2, 7));
});

it("applies one policy to ticket-based reminders and check-backs, leaving ordinary scheduled work available", async () => {
  const { hub, cid, change, act, row } = await setup();
  const opts = { commandId: "train", title: "叫我起床", goal: "提醒我出门", scope: "本人提醒", executeAt: new Date(at(2, 7)).toISOString() };
  await expect(hub.dispatchTicket(opts)).rejects.toMatchObject(denied);
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  expect(await jobs()).toHaveLength(0);
  const check = () => hub.harness.commit(tx => scheduleCheckBackInTx(tx, {
    id: "remind", goalId: "train", conversationId: cid, topicId: "root", title: "提醒我出门", dueAt: at(2, 7),
    stopCondition: "到点", deliveryTarget: "root",
  }), BG);
  await expect(check()).rejects.toMatchObject(denied);
  expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks?.remind).toBeUndefined();
  const work = await hub.dispatchTicket({ ...opts, commandId: "work", title: "整理清单", goal: "核对往返车次", scope: "只读" });
  expect(work.schedule?.nextRunAt).toBe(at(2, 7));
  await change(smart);
  const card = await hub.dispatchTicket(opts);
  expect(card.quietWarning).toMatch(/07:00.*可能静默/);
  await expect(check()).resolves.toMatchObject({ quietWarning: expect.stringContaining("可能静默") });
  expect(await change(strict)).toBe(2);
  expect((await row(card.id)).quietWarning).toContain("绝不打扰");
  await expect(act(card.id, "reschedule", { at: at(2, 6) })).rejects.toMatchObject(denied);
  await act(card.id, "reschedule", { at: at(2, 8) });
  expect(await change(strict)).toBe(1);
  expect((await row(card.id)).quietWarning).toBeUndefined();
});

it.each([0, 60])("rechecks a tightened rule and never replays a stale 07:00 alarm at 08:00 (delay %i)", async minutes => {
  const { hub, scripted, create, change } = await setup(smart);
  const rec = await create(7);
  await change(strict);
  vi.setSystemTime(at(2, 7, minutes));
  hub.harness.resume();
  const state = async () => (await hub.harness.snapshot(KuloMainCheckinsDoc, BG))!.checkins[rec.id]!;
  await waitFor(async () => (await state()).lastOutcome, 3000);
  expect(await state()).toMatchObject({ lastOutcome: minutes === 0 ? "skipped_quiet" : "skipped_missed", nextRunAt: at(3, 7) });
  expect(scripted!.calls.filter(c => c.role === "orchestrator")).toHaveLength(0);
});

it("handles a tightened rule before waking a scheduled worker and preserves the next repeat", async () => {
  const { hub, change, scripted } = await setup(smart);
  const params = {
    commandId: "alarm", title: "闹钟", goal: "提醒我出门", scope: "本人提醒", executeAt: new Date(at(2, 7)).toISOString(),
  };
  const once = await hub.dispatchTicket(params);
  const daily = await hub.dispatchTicket({ ...params, commandId: "repeat", repeatEverySeconds: 86_400 });
  expect(await change(strict)).toBe(2);
  vi.setSystemTime(at(2, 7));
  hub.harness.resume();
  const jobs = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets;
  await waitFor(async () => {
    const rows = await jobs();
    return !!rows[once.id]!.schedule?.plan?.pauseReason && rows[daily.id]!.schedule?.nextRunAt === at(3, 7);
  }, 3000);
  const rows = await jobs();
  expect(rows[once.id]!.schedule?.plan?.pauseReason).toContain("绝不打扰");
  expect(rows[daily.id]!.waiting?.detail).toContain("绝不打扰");
  expect(rows[daily.id]!.activeTaskId).toBeDefined();
  expect(scripted!.calls).toHaveLength(0);
});

it("does not replay a timer after restart or suppress a separate background review", async () => {
  const { hub, cid, change } = await setup(smart);
  const seen: string[] = [];
  for (const title of ["提醒我起床", "核对列车，结果有变动再提醒我"]) {
    await hub.harness.commit(tx => scheduleCheckBackInTx(tx, {
      id: title, goalId: "train-" + title, conversationId: cid, topicId: "root", title, dueAt: at(2, 7),
      stopCondition: "到点", deliveryTarget: "root",
    }), BG);
  }
  await change(strict);
  vi.setSystemTime(at(2, 8));
  const run = new CheckBackRuntime({ harness: hub.harness, executeCheckBack: async ({ record }) => { seen.push(record.title); } });
  try {
    await run.start();
    expect(seen).toEqual(["核对列车，结果有变动再提醒我"]);
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks?.["提醒我起床"]?.lastOutcome).toContain("错过");
  } finally {
    await run.close();
  }
});
