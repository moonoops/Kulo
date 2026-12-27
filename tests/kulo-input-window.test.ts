import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createHubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";
import { InputWindowDoc, speechVisibility } from "../packages/hub/src/conversation-input-window.js";
import type { ChatDisplayItem } from "@kulo/protocol";

const source = { kind: "computer" as const, deviceId: "local", name: "desktop" };
async function fixture() {
  const calls: string[] = [];
  const f = await createHubFixture({ orchestrator: req => {
    calls.push(JSON.stringify(req.messages.filter(m => m.role === "user")));
    return "I heard you.";
  } });
  const send = (requestId: string, content: string, device = source) =>
    f.hub.deliverClientMessage({ type: "chat.send", requestId, content }, device.deviceId, ctx, device);
  return { ...f, calls, send };
}

describe("root utterance admission", () => {
  it("acknowledges each visible input before starting one real model turn, including on duplicate delivery", async () => {
    const { hub, calls, send } = await fixture();
    const first = await send("first", "one-clover");
    const second = await send("second", "two-copper");
    const replay = await send("second", "two-copper");
    const third = await send("third", "three-slate");
    expect(replay.submissionId).toBe(second.submissionId);
    expect(new Set([first.submissionId, second.submissionId, third.submissionId]).size).toBe(3);
    expect(calls).toHaveLength(0);
    const b = await hub.harness.snapshot(InputWindowDoc, ctx);
    expect(b?.batch?.ids).toHaveLength(3);
    await expect(send("third", "other request")).rejects.toThrow();
    await waitFor(async () => (await hub.getTopicView("root")).messages.some(m => m.text === "I heard you."));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/one-clover.*two-copper.*three-slate/);
    expect((await hub.getTopicView("root")).messages.filter(m => m.role === "user").map(m => m.text)).toEqual(["one-clover","two-copper","three-slate"]);
    expect((await hub.harness.snapshot(InputWindowDoc, ctx))?.batch).toBeNull();
  });
  it("a stop before startup cancels the pending run, retaining what was actually said", async () => {
    const { hub, calls, send } = await fixture();
    await send("before", "don't start");
    await hub.deliverClientMessage({ type: "chat.abort", requestId: "stop" }, source.deviceId, ctx, source);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(calls).toHaveLength(0);
    expect((await hub.harness.snapshot(InputWindowDoc, ctx))?.batch).toBeNull();
    expect((await hub.getTopicView("root")).messages.some(m => m.text === "don't start")).toBe(true);
  });
  it("resumes acknowledged but unstarted input exactly once after a Hub restart", async () => {
    const first = await fixture();
    const receipt = await first.send("restart-window", "remember my pending input");
    const { stateDir, identityDir, localEnvRoot } = first;
    await first.close();
    expect(first.calls).toHaveLength(0);
    const calls: string[] = [];
    const re = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot }, orchestrator: r => {
      calls.push(JSON.stringify(r.messages.filter(m => m.role === "user")));
      return "Resumed.";
    } });
    const replay = await re.hub.deliverClientMessage({
      type: "chat.send", requestId: "restart-window", content: "remember my pending input",
    }, source.deviceId, ctx, source);
    expect(replay.submissionId).toBe(receipt.submissionId);
    await waitFor(async () => (await re.hub.getTopicView("root")).messages.some(m => m.text === "Resumed."));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.match(/remember my pending input/g)).toHaveLength(1);
  });
  it("closes the input window before accepting text from a second device", async () => {
    const { hub, send } = await fixture();
    await send("first-device", "first tablet");
    const before = (await hub.harness.snapshot(InputWindowDoc, ctx))?.batch;
    expect(before?.device).toBe(source.deviceId);
    await send("second-device", "second phone", { ...source, deviceId: "another" });
    const after = (await hub.harness.snapshot(InputWindowDoc, ctx))?.batch;
    expect(after?.device).not.toBe(source.deviceId);
    expect(after?.ids.length ?? 0).toBeLessThanOrEqual(1);
    await waitFor(async () => (await hub.getTopicView("root")).messages.some(m => m.text === "I heard you."));
  });
  it("only trusts the visible subset of an actual reply, never an unrelated ID", () => {
    const rows = [1, 2].map((id): ChatDisplayItem => ({ id, role: "assistant", text: "" + id, speech: {kind:"reply", groupId:"file", index:id-1} }));
    expect(speechVisibility(rows, [1])?.note).toContain("parts 2");
    expect(speechVisibility(rows, [1,2])?.note).toBeUndefined();
    expect(speechVisibility(rows, [1,3])).toBeUndefined();
  });
});

