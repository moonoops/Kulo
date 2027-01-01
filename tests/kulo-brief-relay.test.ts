import fs from "node:fs";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import type { ExecutionBrief } from "../packages/hub/src/execution-brief.js";
import { formatWorkerRelayMessage } from "../packages/hub/src/prompts/events-and-jobs.js";
import { workerRelayKey } from "../packages/hub/src/scheduler-relay.js";
import { readOwnExecutionBrief } from "../packages/hub/src/scheduler-report.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { isVerificationAcceptedForCurrentTicket } from "../packages/hub/src/work-verification.js";
import {
  allToolResults, allUserText, createHubFixture, reportTurn, sendAndWait, toolResultText, toolTurn, waitForTopicSettled,
} from "./helpers/hub-harness.js";

const request = "把清单整理成附件发回这里。";
const filename = "清单.txt", original = "三种语言\n简体中文 / English / 日本語";
const summary = "已核对清单中的三种语言。", body = "使用说明：按 UTF-8 打开。仅做静态检查，屏幕阅读器未测。";
const base = { title: "整理清单", role: "kulo", ticketId: "T-0101" };
const report = { state: "ready" as const, summary, deliverable: body, at: 5 };

it("preserves the requested text for a detached reviewer without asset tools", () => {
  const file = { id: "file-id", name: filename, size: Buffer.byteLength(original), kind: "file" as const,
    mimeType: "text/plain", url: "/api/uploads/file-id" };
  const brief: ExecutionBrief = {
    executor: "kulo", runEpoch: 1, revision: 1, request: "请把文字单独发一遍，同时提供文件。",
    verification: "accepted", originalsVerified: true, textOriginals: [{ id: file.id, digest: sha256(Buffer.from(original)) }],
    project: "none", gaps: [], externalActions: false, membersAccepted: false,
    withholdAttachments: false, unavailable: [], published: [],
  };
  const input = {
    ...base, acpMainBrain: true, ownExecution: true, brief,
    report: { ...report, deliverable: original, attachments: [file] },
  };
  const accessible = formatWorkerRelayMessage({ ...input, assetToolsAvailable: true });
  expect(accessible).toMatch(/exact copy/);
  expect(accessible).not.toContain(original);
  const detached = formatWorkerRelayMessage({ ...input, assetToolsAvailable: false });
  expect.soft(detached).toContain(original);
  expect.soft(detached).toContain("cannot inspect or publish");
  expect.soft(detached).not.toMatch(/exact copy|inspect_asset|publish_asset/);
  const overflow = formatWorkerRelayMessage({
    ...input, assetToolsAvailable: false,
    report: { ...input.report, overflowAsset: { id: "internal", name: "report.md", size: 10000, totalChars: 9000 } },
  });
  expect.soft(overflow).toContain("preview only");
  expect(overflow).not.toMatch(/inspect_asset|publish_asset|report\.md/);
});

it("keeps body-only limits and never promotes a bare ready report to a current Hub check", () => {
  const text = formatWorkerRelayMessage({ ...base, report, ownExecution: true });
  expect(text).toContain(body);
  expect(text).toContain("Hub verification unavailable");
  expect(text).not.toContain("Hub verification accepted");
});

it("offers no project diff advice when no workspace changes are supplied", () => {
  for (const acpMainBrain of [false, true]) {
    const text = formatWorkerRelayMessage({ ...base, report, acpMainBrain });
    expect(text).not.toMatch(/inspect staged diffs|kulo_inspect_staged_diff|action=.diff/);
  }
});

it.each([
  { inspect: false, deliverable: body },
  { inspect: true, deliverable: body },
  { inspect: true, deliverable: original },
  { inspect: false, deliverable: original + "\n" + body },
])("returns current checks and sends the original to the originating chat (%#)", async ({ inspect, deliverable }) => {
  let message = "", id = "", inspection = "", receipt = "", step = 0;
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    orchestrator: ctx => {
      switch (step++) {
        case 0: return toolTurn("kulo_dispatch", { inline_wait_ms: 0 });
        case 1: return "开始整理";
        case 2: {
          message = allUserText(ctx);
          const line = message.split("\n").find(s => s.startsWith('[{"asset_id"'));
          id = JSON.parse(line ?? "[]")[0]?.asset_id ?? "missing";
          if (inspect) return toolTurn("kulo_inspect_asset", { asset_id: id, offset: 0, limit: 5 });
          return toolTurn("kulo_publish_asset", { asset_id: id });
        }
        case 3:
          if (inspect) {
            inspection = toolResultText(allToolResults(ctx, "kulo_inspect_asset").at(-1));
            return toolTurn("kulo_publish_asset", { asset_id: id });
          }
      }
      receipt = toolResultText(allToolResults(ctx, "kulo_publish_asset").at(-1));
      return "已发清单，屏幕阅读器未测。";
    },
    worker: [toolTurn("write", { path: filename, content: original }),
      reportTurn(summary, { deliverable, files: [{ path: filename }] }), "已提交"],
  });
  await sendAndWait(hub, request);
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "已发清单，屏幕阅读器未测。"));
  const tickets = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  expect(tickets).toHaveLength(1);
  const t = tickets[0]!;
  expect(t.executionRoute?.kind).toBe("own");
  expect(t.latestReport).toMatchObject({ summary, deliverable, attachments: [expect.objectContaining({ id })] });
  expect(t.projectId).toBeUndefined();
  await expect(hub.inspectStagedDiff(t.id)).rejects.toMatchObject({ code: "staged_workspace_unavailable" });
  expect(isVerificationAcceptedForCurrentTicket(t)).toBe(true);
  expect(receipt).toContain("published");
  expect(view.messages.flatMap(m => m.parts ?? []).filter(p => "assetId" in p)).toMatchObject([{ assetId: id }]);
  expect(JSON.stringify(view.messages)).not.toContain("[KULO_WORKER_RELAY]");
  if (deliverable === original) {
    expect(message).not.toContain(original);
    expect(message).toMatch(/逐字相同|exact copy/);
  } else expect(message).toContain(deliverable);
  expect(message).not.toMatch(/inspect staged diffs|kulo_inspect_staged_diff|action=.diff/);
  if (inspect) {
    expect(inspection).toContain("三种语言");
    expect(inspection).not.toContain("待审产物");
  }
  expect(message).toContain("Hub verification accepted");
  expect(message).toContain("No pending project changes");
  expect(message).toContain("Chat attachments");
  const loaded = hub.uploads.getUpload(id)!;
  expect(hub.uploads.readUploadBytes(loaded).toString()).toBe(original);
  expect(message).toContain('"publication":"unconfirmed"');
  const read = () => hub.harness.commit(async tx => {
    const live = (await tx.doc(KuloStateDoc)).tickets[t.id]!;
    return readOwnExecutionBrief(tx, live, hub.uploads);
  }, BG);
  const verified = await read();
  expect(verified).toMatchObject({ verification: "accepted", published: [id], unavailable: [] });
  if (deliverable === original) {
    for (const [language, cue] of [["zh-CN", /逐字相同/], ["en", /exact copy/]] as const) {
      const reformat = (next: string, withholdAttachments = false) => formatWorkerRelayMessage({
        ...base, ticketId: t.id, ownExecution: true, assetToolsAvailable: true, brief: { ...verified!, language, withholdAttachments },
        report: { ...t.latestReport!, deliverable: next },
      });
      expect(reformat(deliverable)).toMatch(cue);
      expect(reformat(deliverable, true)).toContain(deliverable);
      expect(reformat(deliverable + "！")).toContain(deliverable + "！");
    }
  }
  if (inspect) {
    fs.writeFileSync(loaded.filePath, Buffer.alloc(loaded.record.size, 97));
    const changed = await read();
    expect(changed).toMatchObject({ verification: "unavailable", published: [], unavailable: [id] });
    const stale = formatWorkerRelayMessage({
      ...base, ownExecution: true, brief: changed, report: t.latestReport!,
      artifactPreviews: [{ asset_id: id, summary: "obsolete observation" }],
    });
    expect(stale).toContain(deliverable);
    expect(stale).not.toMatch(/Hub verification accepted|obsolete observation|asset_id/);
  }
  const after = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[t.id]!;
  expect(workerRelayKey(after)).toBe(workerRelayKey(t));
  expect(after.latestReport).toEqual(t.latestReport);
  expect(after.verification).toEqual(t.verification);
});
