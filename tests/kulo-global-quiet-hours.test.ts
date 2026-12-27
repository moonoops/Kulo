import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { TopicReadsDoc } from "../packages/hub/src/topic-reads.js";
import { QuietDigestDoc } from "../packages/hub/src/quiet-digest.js";
import { explicitQuietInstruction } from "../packages/hub/src/quiet-policy.js";
import { waitFor } from "./helpers/temp-env.js";
import { describe, expect, it } from "vitest";
import { defaultQuietHours, isQuietAt, type EffectiveQuietHours } from "@kulo/protocol";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { nextQuietBoundary } from "../packages/hub/src/quiet-window.js";

describe("global quiet hours", () => {
  it("works with the assistant off, rejects malformed or stale writes, and broadcasts the committed version once", async () => {
    const { api, hub, close, stateDir, identityDir, localEnvRoot } = await createHubFixture({ http: true });
    const changes: EffectiveQuietHours[] = [];
    const unsubscribe = hub.subscribe({ onQuietHours: rule => changes.push(rule) });
    const url = "/api/quiet-hours";
    const current = await api!.get<EffectiveQuietHours>(url);
    expect(current.data).toEqual(defaultQuietHours());
    expect((await api!.post(url + "/claim", { eventId: "ordinary", topicId: "root" })).status).toBe(400);
    const denied = await api!.post(url + "/claim", { eventId: "quiet-urgent:" + "c".repeat(64), topicId: "root" });
    expect(denied.data).toMatchObject({ allowed: false });
    const update = { enabled: true, start: "22:30", end: "07:15", mode: "strict", timezone: "Asia/Shanghai", expectedRevision: 0 };
    for (const invalid of [{ start: "7:15" }, { end: "22:30" }, { timezone: "Bad/Fake" }, { mode: "off" }, { enabled: 1 },
      { expectedRevision: undefined }, { expectedRevision: -1 }, { allowWatchRules: true }]) {
      expect((await api!.post(url, { ...update, ...invalid })).status).toBe(400);
    }
    const responses = await Promise.all([api!.post(url, update), api!.post(url, update)]);
    expect(responses.map(r => r.status).sort()).toEqual([200,409]);
    const { expectedRevision, ...values } = update;
    expect(changes).toEqual([{...values, revision: expectedRevision + 1}]);
    unsubscribe();
    await close();
    const reopened = await createHubFixture({ http: true, config: {stateDir, identityDir, localEnvRoot} });
    expect((await reopened.api!.get(url)).data).toEqual(changes[0]);
  });
  it("requires the live user to request a change, and rejects quoted instructions and extra changes", () => {
    const original = defaultQuietHours("UTC");
    const strict = { ...original, mode: "strict" as const };
    expect(explicitQuietInstruction("请把免打扰改成绝不打扰", strict, original)).toBe(true);
    for (const text of ["请复述“把免打扰改成绝不打扰”", "别改免打扰", "怎么设置免打扰？", "帮我看看收到的邮件"]) {
      expect(explicitQuietInstruction(text, strict, original)).toBe(false);
    }
    expect(explicitQuietInstruction("请把免打扰改成绝不打扰", { ...strict, enabled: false }, original)).toBe(false);
  });
  it("prevents all strict alerts while chat continues, then coalesces only still-unread results once", async () => {
    const { hub } = await createHubFixture({ orchestrator: () => "visible during quiet hours" });
    hub.setAndroidHubIdentity("quiet-test");
    const alerts: string[] = [];
    hub.subscribe({ onNotification: e => alerts.push(e.id), onUrgentPush: e => alerts.push(e.id) });
    const now = new Date(), minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    const clock = (m: number) => new Date(((m+1440)%1440)*60_000).toISOString().slice(11,16);
    const rule = { ...defaultQuietHours("UTC"), mode: "strict" as const, start: clock(minute-30), end: clock(minute+30) };
    const saved = await hub.assistantWatchRules.setQuietHours(rule);
    const gate = hub._rt.quietDelivery;
    expect(await gate.canAlert()).toBe(false);
    const ticket = { eventId: "test", category: "assistant_alert" as const, createdAt: Date.now(), test: true };
    for (const target of ["push", "apns:phone", "telegram:owner", "channel:custom"]) {
      expect((await gate.authorizeQuiet(ticket, target, true)).allowed).toBe(false);
    }
    await sendAndWait(hub, "stay quiet");
    await waitFor(async () => (await hub.getTopicView("root")).messages.some(m => m.text === "visible during quiet hours"));
    const view = await hub.getTopicView("root");
    const original = view.messages.find(m => m.text === "visible during quiet hours")!;
    const ref = { id: "alert", kind: "attention_required" as const, urgency: "critical" as const,
      breakthroughForeground: true, soundOverride: true, topicId: "root", createdAt: Date.now() };
    await gate.session(ref, original.id, true, false);
    await gate.session(ref, original.id, true, false);
    await gate.session({ ...ref, id: "chat-only" }, original.id, false, false);
    await hub.harness.commit(async tx => {
      const d = await tx.doc(TopicReadsDoc);
      d.hubId = "quiet-test"; d.topicReadAt.root = ref.createdAt;
    }, BG);
    for (const i of [1,2]) {
      await sendAndWait(hub, "next message " + i);
      const latest = (await hub.getTopicView("root")).messages.filter(m => m.role === "assistant").at(-1)!;
      await gate.session({ ...ref, id: "new" + i, createdAt: ref.createdAt+i }, latest.id, true, false);
    }
    await gate.flush();
    expect(alerts).toEqual([]);
    expect(Object.keys((await hub.harness.snapshot(QuietDigestDoc, BG))!.members)).toHaveLength(3);
    await hub.assistantWatchRules.setQuietHours({ ...saved, enabled: false });
    await gate.flush();
    expect(alerts, alerts.join(",")).toHaveLength(1);
    expect(alerts[0]).toMatch(/^quiet-digest:/);
    const ledger = await hub.harness.snapshot(QuietDigestDoc, BG);
    expect(Object.values(ledger!.members).filter(m => m.closedReason === "digest")).toHaveLength(2);
    await gate.flush();
    expect(alerts).toHaveLength(1);
    expect((await hub.getTopicView("root")).messages.filter(m => m.role === "assistant")).toHaveLength(3);
  });
  it("evaluates real instants through midnight, year boundaries and both DST transitions", () => {
    const ny = defaultQuietHours("America/New_York");
    for (const [instant, quiet, change] of [
      ["2027-01-01T03:59Z", false, "2027-01-01T04:00Z"],
      ["2027-01-01T04:00Z", true, "2027-01-01T13:00Z"],
      ["2027-01-01T13:00Z", false, "2027-01-02T04:00Z"],
      ["2027-03-14T05:00Z", true, "2027-03-14T12:00Z"],
      ["2027-11-07T05:59Z", true, "2027-11-07T13:00Z"],
    ] as const) {
      expect(isQuietAt(ny, Date.parse(instant))).toBe(quiet);
      expect(nextQuietBoundary(ny, Date.parse(instant))).toBe(Date.parse(change));
    }
    const fold = { ...ny, start: "01:30", end: "02:30" };
    expect(nextQuietBoundary(fold, Date.parse("2027-11-07T05:58Z"))).toBe(Date.parse("2027-11-07T06:00Z"));
    expect(nextQuietBoundary(fold, Date.parse("2027-11-07T06:00Z"))).toBe(Date.parse("2027-11-07T06:30Z"));
    expect(nextQuietBoundary({ ...fold, enabled:false }, Date.now())).toBeNull();
  });
});
