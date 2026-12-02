import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_DAILY_METRIC_KEYS,
  type ChatDisplayItem, type LiveStreamState, type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import { mentionsHealth, PushPrivacyTracker, type PushPrivacyPort } from "../packages/hub/src/push-privacy.js";

const dirs: string[] = [];
const epoch = 1_800_000_000_000;
const filename = "push-privacy-state.json";
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function setup(maxEntries?: number) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-push-privacy-"));
  dirs.push(stateDir);
  const onPersist = vi.fn();
  const options = { stateDir, maxEntries, now: () => epoch, onPersist };
  const file = path.join(stateDir, filename);
  return { tracker: new PushPrivacyTracker(options), file, options, onPersist,
    read: () => JSON.parse(fs.readFileSync(file, "utf8")) as { privateTopicIds: string[]; privateTicketIds: string[] } };
}
function topic(id: string, extra: Partial<TopicSummary> = {}): TopicSummary {
  return { id, conversationId: 1, title: "Build", createdAt: epoch, updatedAt: epoch, ...extra };
}
function ticket(id: string, extra: Partial<TicketCardView> = {}): TicketCardView {
  return { id, title: "Build", role: "builder", roleLabel: "Builder", status: "running", envId: "local",
    workspaceDir: "/work", createdAt: epoch, updatedAt: epoch, ...extra };
}
type HistoryCall = NonNullable<ChatDisplayItem["toolCalls"]>[number];
function call(extra: Partial<HistoryCall> = {}): HistoryCall {
  return { id: "call-1", name: "read", argsSummary: "", ...extra };
}
function state(privateTopicIds: string[], privateTicketIds: string[]) {
  return { version: 1, privateTopicIds, privateTicketIds, updatedAt: epoch };
}

describe("push privacy measurements", () => {
  it("recognizes the existing terms and metric keys, Chinese calorie and jin measurements", () => {
    const { tracker } = setup();
    const port: PushPrivacyPort = tracker;
    const measurements = [
      "Apple Health", "apple_health", "Health-Kit", "kulo_apple_health", "HKWorkoutSession", "HKCategorySample",
      "HKQuantityType", "HEALTH", "BPM", "HRV", "SpO2", "VO2", "sleep", "workouts", "blood pressure", "heart rate",
      "body fat", "步数", "心率", "血氧", "血压", "睡眠", "体脂", "体重", "呼吸频率", "健康", "千卡", "卡路里",
      "12,300步", "73次／分", "73 次/分", "72公斤", "72 千克", "消耗 420 大卡", "大卡", "早上称是 128.6 斤", "120斤",
      "step-count", "14k walking steps", "steps: 16,000", '{"metric": "steps"}', "Your weight today", "weighed in",
      "Pulse", "body mass", "oxygen saturation", "blood oxygen", "breathing rate", "beats per minute", "resting heart",
      "heart-rate variability", "slept", "calories", "active energy", "basal energy", "exercise minutes", "standing minutes",
      "flights climbed", "walking distance", "SpO₂", "VO₂", "运动时长", "锻炼分钟", "站立分钟", "静息脉搏", "呼吸率",
      "耗氧量", "步行距离", "爬楼", "基础代谢", "活动能量", "68 kg", "170 pounds", "120 mmHg", "58 beats/min",
      "16 breaths / min", "39 ml/kg/min", ...APPLE_HEALTH_BODY_METRICS, ...APPLE_HEALTH_DAILY_METRIC_KEYS.filter(key => key !== "steps"),
    ];
    for (const text of measurements) {
      expect(mentionsHealth(undefined, "", text), text).toBe(true);
      expect(port.mentionsHealth(text), text).toBe(true);
    }
    const ordinary = ["Next steps", "Deployment steps are ready", "Step 3 is a rebuild.", "61.73", "斤斤计较",
      "请查看下一步", "Staging is healthy", "8 files", "steps", ""];
    for (const text of ordinary) expect(mentionsHealth(undefined, text), text).toBe(false);
    expect(mentionsHealth()).toBe(false);
  });
});

describe("observed push privacy provenance", () => {
  it("uses the latest user message even after an assistant reply", () => {
    const { tracker, onPersist } = setup();
    const first = { id: 1, role: "user", text: "62.5 kg" } as const;
    const second = { id: 2, role: "user", text: "Review the deployment steps" } as const;
    const reply = { id: 3, role: "assistant", text: "Confirmed" } as const;
    expect(tracker.observeTopicView("build", [first, second, reply])).toBe(false);
    expect(tracker.observeTopicView("metrics", [second, first, reply])).toBe(true);
    expect(tracker.observeTopicView("metrics", [second, reply])).toBe(false);
    expect(onPersist).toHaveBeenCalledTimes(1);
  });

  it("reads provenance across historical calls, message metadata and active tools", () => {
    const { tracker, read } = setup();
    const receipt = { text: "61.73", isError: false, details: { dataSource: "apple-health" } };
    const historical = [
      call({ name: "KULO_APPLE_HEALTH" }), call({ id: "tool:kulo_apple_health:4" }),
      call({ argsSummary: '{"dataSource":"apple-health","sample":"private fixture"}' }),
      { ...call(), arguments: { dataSource: "apple-health" } },
      call({ argsSummary: "kulo_apple_health" }), call({ actionSummary: "Read sleep totals" }),
      call({ result: { text: '{"dataSource":"apple-health","sample":61.73}', isError: false } }),
      call({ result: { text: "66 bpm", isError: false } }), call({ result: receipt }),
    ];
    const followUp: ChatDisplayItem = { id: 2, role: "user", text: "Any updates?" };
    for (const [i, historyCall] of historical.entries()) {
      const log: ChatDisplayItem = { id: 1, role: "assistant", text: "", toolCalls: [call(), historyCall] };
      expect(tracker.observeTopicView("history-" + i, [log, followUp])).toBe(true);
    }
    const meta = { dataSource: "apple-health" };
    expect(tracker.observeTopicView("metadata", [{ ...followUp, meta }, followUp])).toBe(true);
    const liveArgs = { callId: "tool-2", name: "read", argsSummary: '{"dataSource":"apple-health"}' };
    const liveOutput = { callId: "tool-2", name: "read", output: { dataSource: "apple-health" } };
    const active: Array<LiveStreamState["activeTools"][number]> = [
      { callId: "tool-2", name: "kulo_apple_health" }, { callId: "kulo_apple_health#2", name: "read" },
      { callId: "tool-2", name: "read", outputTail: '{"dataSource":"apple-health"}' },
      { callId: "tool-2", name: "read", outputTail: "Your weight is 128 斤" }, liveArgs, liveOutput,
    ];
    for (const [i, tool] of active.entries()) {
      expect(tracker.observeTopicView("live-" + i, [], { activeTools: [{ name: "read", callId: "1" }, tool] })).toBe(true);
    }
    expect(tracker.observeTopicView("ordinary", [{ ...followUp, meta: { dataSource: "manual" }, toolCalls: [
      call({ argsSummary: "deployment steps", result: { text: "61.73", isError: false } }),
    ] }], { activeTools: [{ callId: "check", name: "build" }] })).toBe(false);
    expect(read()).toEqual(state([...historical.map((_, i) => "history-" + i), "metadata", ...active.map((_, i) => "live-" + i)], []));
  });

  it("batches topic titles and previews and persists inherited tickets in the same write", () => {
    const { tracker, options, read, onPersist } = setup();
    expect(tracker.observeTicket(ticket("before", { originTopicId: "one" }))).toBe(false);
    expect(tracker.observeTicket(ticket("moved", { originTopicId: "one" }))).toBe(false);
    expect(tracker.observeTicket(ticket("moved", { originTopicId: "other" }))).toBe(false);
    const topics = [topic("one", { title: "心率" }), topic("two", { lastMessagePreview: "128.6 斤" }), topic("other")];
    expect(tracker.observeTopics(topics)).toBe(true);
    expect(read()).toEqual(state(["one", "two"], ["before"]));
    expect(tracker.observeTopics(topics)).toBe(false);
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(tracker.observeTicket(ticket("after", { originTopicId: "two" }))).toBe(true);
    expect(tracker.observeTicket(ticket("root-child"))).toBe(false);
    expect(tracker.markTopicPrivate("root")).toBe(true);
    expect(onPersist).toHaveBeenCalledTimes(3);
    const cold = new PushPrivacyTracker(options);
    expect(read().privateTicketIds).toEqual(["before", "after", "root-child"]);
    expect(cold.isTicketPrivate("before")).toBe(true);
    expect(cold.isTicketPrivate("unobserved")).toBe(true);
    expect(tracker.isTicketPrivate("moved")).toBe(false);
  });

  it("classifies each ticket field and keeps the mark across an ordinary follow-up", () => {
    const { tracker } = setup();
    const report = { state: "progress", summary: "Update", at: epoch } as const;
    const fields: Partial<TicketCardView>[] = [
      { title: "64 bpm" }, { userSummary: "睡眠" }, { latestReport: { ...report, summary: "active energy" } },
      { latestReport: { ...report, question: "心率是多少？" } }, { waiting: { since: epoch, reason: "user", detail: "体重" } },
    ];
    fields.forEach((extra, index) => {
      const id = "ticket-" + index;
      expect(tracker.observeTicket(ticket(id, extra))).toBe(true);
      expect(tracker.observeTicket(ticket(id))).toBe(false);
      expect(tracker.isTicketPrivate(id)).toBe(true);
    });
    expect(tracker.isTopicPrivate("root")).toBe(false);
    expect(tracker.isTicketPrivate("ordinary")).toBe(false);
  });
});

describe("durable push privacy LRU", () => {
  it("bounds private topics and tickets independently to the newest 2000 by default", () => {
    const { tracker, read, options, onPersist } = setup();
    const topics = Array.from({ length: 2_000 }, (_, n) => topic("topic-" + n, { title: "心率" }));
    for (let n = 0; n <= 2_000; n++) tracker.observeTicket(ticket("ticket-" + n, { originTopicId: "origin" }));
    tracker.observeTopics([...topics, topic("origin", { title: "心率" })]);
    const saved = read();
    expect(saved.privateTopicIds).toEqual([...topics.slice(1).map(t => t.id), "origin"]);
    expect(saved.privateTicketIds).toEqual(Array.from({ length: 2_000 }, (_, i) => "ticket-" + (i + 1)));
    const cold = new PushPrivacyTracker(options);
    expect(cold.isTopicPrivate("topic-0")).toBe(false);
    expect(cold.isTicketPrivate("ticket-0")).toBe(false);
    expect(cold.isTicketPrivate("ticket-1")).toBe(true);
    expect(tracker.isTicketPrivate("ticket-0")).toBe(true);
    expect(onPersist).toHaveBeenCalledTimes(1);
  });

  it("loads the newest entries under a smaller local limit without rewriting a replica snapshot", () => {
    const { tracker, file, onPersist } = setup(2);
    const replica = JSON.stringify(state(["a", "b", "c"], ["x", "y", "z"]));
    fs.writeFileSync(file, replica);
    tracker.reloadFromDisk();
    expect(tracker.isTopicPrivate("a")).toBe(false);
    expect(tracker.isTopicPrivate("b")).toBe(true);
    expect(tracker.isTicketPrivate("x")).toBe(false);
    expect(tracker.isTicketPrivate("z")).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(replica);
    expect(onPersist).not.toHaveBeenCalled();
  });

  it("refreshes hits and repeated marks without writing until a set changes", () => {
    const { tracker, file, read, onPersist } = setup(3);
    for (const id of ["a", "b", "c"]) { tracker.markTopicPrivate(id); tracker.markTicketPrivate(id); }
    const before = fs.readFileSync(file, "utf8");
    expect(tracker.isTopicPrivate("a")).toBe(true);
    expect(tracker.markTopicPrivate("b")).toBe(false);
    expect(tracker.isTicketPrivate("c")).toBe(true);
    expect(tracker.markTicketPrivate("b")).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(onPersist).toHaveBeenCalledTimes(6);
    tracker.markTopicPrivate("d");
    tracker.markTicketPrivate("d");
    expect(read()).toEqual(state(["a", "b", "d"], ["c", "b", "d"]));
    expect(tracker.isTopicPrivate("c")).toBe(false);
    expect(tracker.isTicketPrivate("a")).toBe(false);
  });

  it("skips a batch whose final membership is unchanged", () => {
    const { tracker, onPersist } = setup(1);
    expect(tracker.markTopicPrivate("a")).toBe(true);
    expect(tracker.observeTopics([topic("b", { title: "心率" }), topic("a", { title: "心率" })])).toBe(false);
    expect(onPersist).toHaveBeenCalledTimes(1);
  });

  it("preserves recent explicit ticket marks when reloading unchanged capped state", () => {
    const { tracker, onPersist, read } = setup(2);
    for (const id of ["first", "second", "third"]) tracker.observeTicket(ticket(id, { originTopicId: "source" }));
    tracker.markTopicPrivate("source");
    tracker.markTicketPrivate("direct");
    expect(read().privateTicketIds).toEqual(["third", "direct"]);
    tracker.reloadFromDisk();
    expect(tracker.isTicketPrivate("direct")).toBe(true);
    expect(tracker.isTicketPrivate("first")).toBe(true);
    expect(read().privateTicketIds).toEqual(["third", "direct"]);
    expect(onPersist).toHaveBeenCalledTimes(2);
  });

  it("replaces private files atomically after fsync using an exclusive temporary file", () => {
    const { tracker, file, options, read } = setup();
    const open = vi.spyOn(fs, "openSync"), sync = vi.spyOn(fs, "fsyncSync"), rename = vi.spyOn(fs, "renameSync");
    tracker.markTopicPrivate("first");
    const [temp, flags, mode] = open.mock.calls.find(([name]) => String(name).endsWith(".tmp"))!;
    expect(Number(flags) & fs.constants.O_EXCL).toBe(fs.constants.O_EXCL);
    expect(mode).toBe(0o600);
    expect(rename.mock.calls[0]).toEqual([temp, file]);
    expect(sync.mock.invocationCallOrder[0]).toBeLessThan(rename.mock.invocationCallOrder[0]!);
    const old = fs.openSync(file, "r");
    try {
      tracker.markTicketPrivate("second");
      expect(JSON.parse(fs.readFileSync(old, "utf8"))).toEqual(state(["first"], []));
      expect(read()).toEqual(state(["first"], ["second"]));
    } finally { fs.closeSync(old); }
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(options.stateDir)).toEqual([filename]);
    open.mockClear();
    tracker.reloadFromDisk();
    const readFlags = Number(open.mock.calls.find(([name]) => name === file)?.[1]);
    expect(readFlags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
    expect(readFlags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
  });

  it("keeps the old file and retries an interrupted write on a duplicate observation", () => {
    const { tracker, file, options, onPersist, read } = setup();
    tracker.markTopicPrivate("first");
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw new Error("private fixture body"); });
    expect(() => tracker.observeTicket(ticket("second", { title: "体重" }))).toThrowError(/^Could not persist push privacy state$/);
    expect(tracker.isTicketPrivate("second")).toBe(true);
    expect(read()).toEqual(state(["first"], []));
    expect(fs.readdirSync(options.stateDir)).toEqual([filename]);
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(tracker.observeTicket(ticket("second"))).toBe(true);
    expect(fs.statSync(file).isFile()).toBe(true);
    expect(read()).toEqual(state(["first"], ["second"]));
    expect(onPersist).toHaveBeenCalledTimes(2);
  });

  it("replaces replica state on reload, treats ENOENT as empty and clears origin mappings on reset", () => {
    const { tracker, file, read, options, onPersist } = setup();
    tracker.reset();
    expect(fs.existsSync(file)).toBe(false);
    tracker.observeTicket(ticket("old", { originTopicId: "source" }));
    tracker.observeTicket(ticket("derived", { originTopicId: "replica" }));
    tracker.markTopicPrivate("initial");
    fs.writeFileSync(file, JSON.stringify(state(["replica"], ["replica-ticket"])));
    tracker.reloadFromDisk();
    expect(tracker.isTopicPrivate("initial")).toBe(false);
    expect(tracker.isTopicPrivate("replica")).toBe(true);
    expect(tracker.isTicketPrivate("replica-ticket")).toBe(true);
    expect(tracker.isTicketPrivate("derived")).toBe(true);
    expect(new PushPrivacyTracker(options).isTicketPrivate("derived")).toBe(true);
    tracker.reloadFromDisk();
    fs.unlinkSync(file);
    tracker.reloadFromDisk();
    expect(tracker.isTopicPrivate("replica")).toBe(false);
    expect(tracker.isTicketPrivate("replica-ticket")).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(onPersist).toHaveBeenCalledTimes(2);
    tracker.observeTicket(ticket("child", { originTopicId: "source" }));
    tracker.reset();
    tracker.markTopicPrivate("source");
    expect(tracker.isTicketPrivate("child")).toBe(false);
    expect(tracker.isTicketPrivate("old")).toBe(false);
    tracker.markTicketPrivate("direct");
    tracker.reset();
    expect(read()).toEqual(state([], []));
    tracker.reset();
    expect(onPersist).toHaveBeenCalledTimes(5);
  });

  it.each(["private fixture invalid JSON", JSON.stringify({ ...state([], []), version: 2 }),
    JSON.stringify({ ...state([], []), privateTicketIds: [1] }), JSON.stringify({ ...state([], []), updatedAt: null })])(
    "suppresses previews through corrupt cold starts and reloads without overwriting the original", contents => {
      const { options, file, onPersist, read } = setup();
      fs.writeFileSync(file, contents);
      const tracker = new PushPrivacyTracker(options);
      expect(tracker.isTopicPrivate("unlabeled")).toBe(true);
      expect(tracker.isTicketPrivate("unknown")).toBe(true);
      expect(tracker.markTopicPrivate("new")).toBe(false);
      expect(tracker.observeTicket(ticket("derived", { originTopicId: "restored" }))).toBe(false);
      expect(tracker.observeTicket(ticket("late", { title: "78 bpm" }))).toBe(false);
      tracker.observeTopicView("stream", [], { activeTools: [{ name: "kulo_apple_health", callId: "read" }] });
      tracker.observeTopics([topic("listed", { lastMessagePreview: "128.6斤" })]);
      tracker.reloadFromDisk();
      expect(fs.readFileSync(file, "utf8")).toBe(contents);
      expect(onPersist).not.toHaveBeenCalled();
      fs.writeFileSync(file, JSON.stringify(state(["restored"], [])));
      tracker.reloadFromDisk();
      expect(tracker.isTopicPrivate("restored")).toBe(true);
      expect(tracker.isTopicPrivate("unlabeled")).toBe(false);
      expect(read()).toEqual(state(["restored", "new", "stream", "listed"], ["derived", "late"]));
      expect(onPersist).toHaveBeenCalledTimes(1);
      fs.writeFileSync(file, contents);
      tracker.reloadFromDisk();
      expect(tracker.isTicketPrivate("unknown")).toBe(true);
      tracker.reset();
      expect(tracker.isTicketPrivate("unknown")).toBe(false);
      expect(onPersist).toHaveBeenCalledTimes(2);
    });

  it("keeps known provenance for unlabeled updates seen during an outage", () => {
    const { tracker, file, read } = setup();
    tracker.markTopicPrivate("source");
    tracker.markTopicPrivate("listed");
    tracker.markTopicPrivate("untouched");
    tracker.markTicketPrivate("task");
    fs.writeFileSync(file, "{");
    tracker.reloadFromDisk();
    tracker.observeTicket(ticket("child", { originTopicId: "source" }));
    tracker.observeTopicView("source", [{ id: 1, role: "user", text: "61.73" }]);
    tracker.observeTopics([topic("listed", { lastMessagePreview: "61.73" })]);
    tracker.observeTicket(ticket("task", { userSummary: "61.73" }));
    fs.writeFileSync(file, JSON.stringify(state([], [])));
    tracker.reloadFromDisk();
    expect(read()).toEqual(state(["source", "listed"], ["child", "task"]));
    expect(tracker.isTopicPrivate("untouched")).toBe(false);
  });

  it("declines symlinks even when their targets contain a valid empty state", () => {
    const { tracker, options, file, onPersist } = setup();
    const other = path.join(options.stateDir, "target");
    const contents = JSON.stringify(state([], []));
    fs.writeFileSync(other, contents);
    fs.symlinkSync(other, file);
    tracker.reloadFromDisk();
    expect(tracker.isTicketPrivate("unlabeled")).toBe(true);
    expect(tracker.markTicketPrivate("new")).toBe(false);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(onPersist).not.toHaveBeenCalled();
    tracker.reset();
    expect(fs.lstatSync(file).isFile()).toBe(true);
    expect(fs.readFileSync(other, "utf8")).toBe(contents);
  });
});
