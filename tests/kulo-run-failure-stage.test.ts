import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as D from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createHubFixture, sendAndWait, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { failureEvidence, RunFailureEntry } from "../packages/hub/src/run-failure-stage.js";
import { extractDisplayMessages } from "../packages/hub/src/hub-display-projection.js";

it("reports an interrupted continuation beside its input without trusting error wording, rerunning a tool or adding to the prompt", async () => {
  const { hub } = await createHubFixture({ orchestrator: [
    toolTurn("kulo_status", { action: "members" }),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: 本轮上下文校验未通过，已停止请求。请重新发送。 private text" }),
  ] });
  await sendAndWait(hub, "查看成员", { requestId: "step" });
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureTaskId));
  const sourceMessageId = v.messages.find(m => m.role === "user")!.id;
  expect(v.live.runFailure).toMatchObject({ sourceMessageId, stage: "continuation" });
  const notes = v.messages.filter(m => m.role === "system_note");
  expect(notes).toHaveLength(1);
  expect(notes[0]?.text).toContain("工具步骤");
  const view = await hub.rootConversation.context(ctx);
  expect(view.entries.filter(D.ToolResultEntry.is)).toHaveLength(1);
  const entry = view.entries.find(RunFailureEntry.is)!;
  expect(entry.model).toBeUndefined();
  expect(JSON.stringify(entry)).not.toMatch(/idle_timeout|private text/);
  expect(JSON.stringify(view.messages)).not.toContain(notes[0]!.text);
});

it("does not publish failed model content or infer a stage from an earlier attempt or a different user", () => {
  const user = { kind: KuloUserEntry.kind, id: 3, data: { kuloContentVersion: 1, text: "hi", attachments: [] } } as unknown as D.EntryRecord;
  const error = { kind: D.AssistantEntry.kind, id: 4, model: [{
    ...fauxAssistantMessage("provider draft", { stopReason: "error" }), kuloFailure: { stage: "model_stream", taskId: 23 },
  }] } as unknown as D.EntryRecord;
  const failure = { taskId: 24, reason: "model_error", first: 3, inputs: [] } as unknown as D.RunFailure;
  expect(failureEvidence(failure, [user, error])?.failureStage).toBeUndefined();
  expect(failureEvidence({ ...failure, reason: "aborted" }, [user, error])).toBeUndefined();
  expect(failureEvidence({ ...failure, first: 1 as D.EntryId }, [user, error])).toBeUndefined();
  expect(extractDisplayMessages([user, error]).map(m => m.role)).toEqual(["user"]);
});

it.each([["members", "publication"], ["invalid_action", "tool"]])("explains empty answers after %s without inventing a reply or a failed task", async (action, stage) => {
  const { hub } = await createHubFixture({ orchestrator: [
    toolTurn("kulo_status", { action }), fauxAssistantMessage([], { stopReason: "stop" }),
  ] });
  expect((await sendAndWait(hub, "有几位成员？", { requestId: "empty" })).status).toBe("done");
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureStage), 3000);
  expect(v.live.runFailure).toBeUndefined();
  expect(v.messages.map(m => m.role)).toEqual(["user", "system_note"]);
  expect(v.messages[1]!.meta?.sourceMessageId).toBe(v.messages[0]!.id);
  expect(v.messages[1]!.meta?.failureStage).toBe(stage);
});
