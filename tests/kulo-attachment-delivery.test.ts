import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { formatReplyHandoff } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { checkedNativeAnswer } from "../packages/hub/src/attachment-delivery.js";
import { requestsChatAttachment } from "../packages/hub/src/attachment-request.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { resolveGeneratedMediaName, resolvePublishedDisplayName } from "../packages/hub/src/uploads.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import {
  allToolResults, allUserText, collectContextTools, createHubFixture, reportTurn, sendAndWait, toolResultText, toolTurn, waitForTopicSettled,
  type HubFixture, type HubFixtureOptions,
} from "./helpers/hub-harness.js";

const files = async (hub: HubFixture["hub"], topicId = "root") =>
  (await hub.getTopicView(topicId)).messages.flatMap(m => m.parts ?? []).flatMap(p => "assetId" in p && p.asset ? [p.asset] : []);
const request = "请把 result.csv 作为附件发送到这条对话里。";
const pub = () => toolTurn("kulo_publish_asset", { path: "result.csv" });
const csv = "item,count\nbook,2\n";

function csvAssignment(member: () => string, receipts?: unknown[]): HubFixtureOptions["worker"] {
  let step = 0, taskId = "";
  return ctx => {
    if (!collectContextTools(ctx).has("kulo_work")) {
      return allToolResults(ctx, "write").length
        ? reportTurn("已汇总", { files: [{ path: "result.csv" }] })
        : toolTurn("write", { path: "result.csv", content: csv });
    }
    const result = () => JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
    switch (step++) {
      case 0: return toolTurn("kulo_work", { action: "delegate", member_id: member(), goal: "汇总书籍并提交 CSV 原件" });
      case 1: taskId = result().task_id; return toolTurn("kulo_work", { action: "wait" });
      case 2: return toolTurn("kulo_work", { action: "inspect", task_id: taskId });
      case 3: return toolTurn("kulo_work", { action: "inspect", task_id: taskId, asset_id: result().report.attachments[0].id });
      case 4:
        if (result().text !== csv) return toolTurn("kulo_report", { state: "failed", summary: "CSV 内容不匹配" });
        return toolTurn("kulo_work", { action: "accept", task_id: taskId, feedback: "已核对原件" });
      case 5:
        if (receipts) {
          receipts.push(result().staged_asset_ids);
          return toolTurn("kulo_work", { action: "accept", task_id: taskId, feedback: "已核对原件" });
        }
        return reportTurn("汇总原件已核对");
      default:
        receipts?.push(result().staged_asset_ids);
        return reportTurn("汇总原件已核对");
    }
  };
}

describe("requested chat attachments", () => {
  it("honors an in-flight change to local-only delivery even when the original id is known", async () => {
    const gate = createGate(), correction = "改为只保存在本地，不要发附件。";
    let active = false, attempted = false, assetId = "";
    const { hub, scripted } = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: [
        toolTurn("kulo_dispatch", { inline_wait_ms: 0 }), "正在准备。",
        async () => {
          const [ticket] = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
          assetId = ticket!.latestReport!.attachments![0]!.id;
          return toolTurn("kulo_publish_asset", { asset_id: assetId });
        },
        () => { attempted = true; return "按最新要求仅保存在本地。"; },
      ],
      worker: async ctx => {
        if (!allUserText(ctx).includes(correction)) {
          active = true;
          await gate.promise;
          return reportTurn("旧稿");
        }
        return allToolResults(ctx, "write").length
          ? reportTurn("已生成本地文件", { files: [{ path: "result.csv" }] })
          : toolTurn("write", { path: "result.csv", content: csv });
      },
    });
    try {
      await sendAndWait(hub, request);
      await waitFor(() => active);
      const [ticket] = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
      await hub.steerTicket({ ticketId: ticket!.id, commandId: "change-delivery", text: correction });
    } finally { gate.resolve(); }
    await waitForTopicSettled(hub, "root", () => attempted);
    expect(assetId).toBeTruthy();
    const calls = scripted!.calls.filter(c => c.role === "orchestrator");
    expect(allToolResults(calls.at(-1)!.ctx, "kulo_publish_asset").at(-1)?.isError).toBe(true);
    expect(await files(hub)).toHaveLength(0);
  });
  it.each([false, true])("keeps the sanitized troubleshooting note when a requested file is missing (%s)", async missing => {
    const name = "Kulo-reply-check.md";
    const body = formatReplyHandoff({ id: 37, role: "system_note", meta: {
      failureTaskId: 17, sourceMessageId: 12, failureStage: "model_start", failureSignal: "upstream_http_5xx",
      path: "builtin", privateText: "private-fixture", account: "private-account", screenshot: "private-image",
    } }, "zh-CN")!;
    const { hub, dir, api } = await createHubFixture({
      enableLocalEnv: true, http: true, orchestrator: [
        body, toolTurn("tool_search", { query: "kulo_publish_asset", limit: 3 }),
        toolTurn("kulo_publish_asset", { path: name }), missing ? "附件未送达，正文仍可复制。" : "已附上。",
      ],
    });
    await sendAndWait(hub, "我想换个地方修，请给我一份排查说明。");
    await hub.rootConversation.waitForIdle(BG);
    expect(await files(hub)).toHaveLength(0);
    if (!missing) writeFileSync(join(dir, "workspace", name), body);
    await sendAndWait(hub, "请把这份说明作为附件发到这里。");
    await hub.rootConversation.waitForIdle(BG);
    const { messages } = await hub.getTopicView("root");
    expect(messages.filter(m => m.text === body)).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain("private-");
    const sent = await files(hub);
    if (missing) {
      expect(sent).toHaveLength(0);
      expect(messages.at(-1)?.text).toContain("未送达");
    } else {
      expect(sent.map(f => f.name)).toEqual([name]);
      expect((await api!.get(sent[0]!.url)).text).toBe(body);
    }
  });

  it.each([
    "请把发票作为可下载的附件交给我。", "发附件", "请附上 PDF", "请重发这个文件。", "请把结果发到这里，做成 CSV。",
    "Send me the CSV file in this chat.", "Please attach the result.", "Please deliver the PDF as an attachment.",
    "Please leave the original files untouched and send an HTML attachment.", "Send me `report.csv`.",
  ])("requires a receipt for %s", text => {
    expect(requestsChatAttachment(text)).toBe(true);
  });

  it.each([
    "把报告写成 HTML，只保存在本地。", "先预览，等我确认后再发送附件。", "这个页面如何发送附件？",
    "我发给你的附件里有什么？", "给我概括一下附件里的内容", "这次只要文字，不要附件。", "请把附件发送给客户的邮箱。",
    "请解释一下“把报告作为附件发给我”这句话。", "Write a summary to a file called report.md.", "Do not send the file.",
    "Summarize the attached document.", "How can I send a file?", "What does it mean to send a file as an attachment?",
  ])("does not interpret as a delivery request: %s", text => {
    expect(requestsChatAttachment(text)).toBe(false);
  });

  it("leaves local saves, previews and ordinary answers alone", async () => {
    const { hub, scripted } = await createHubFixture({ orchestrator: ["本地已保存。", "预览如下。", "你好！"] });
    for (const text of ["请把文档只在本地保存。", "请只在聊天中给出预览，不要附件。", "你好"]) await sendAndWait(hub, text);
    const { messages } = await waitForTopicSettled(hub);
    expect(messages.filter(m => m.role === "assistant").map(m => m.text)).toEqual(["本地已保存。", "预览如下。", "你好！"]);
    expect(scripted!.calls.filter(c => c.role === "orchestrator")).toHaveLength(3);
  });

  it("never starts a new dispatch or write during a delivery correction", async () => {
    const { hub, dir, scripted } = await createHubFixture({
      enableLocalEnv: true, orchestrator: ["已发送。", toolTurn("write", { path: "out.txt", content: "redo" }), "已重发。"],
    });
    await sendAndWait(hub, request);
    const { messages } = await waitForTopicSettled(hub);
    expect(messages.at(-1)?.text).toContain("未送达");
    expect(scripted!.calls.at(-1)?.ctx.messages.some(m => m.role === "toolResult" && m.toolName === "write" && !m.isError)).toBe(false);
    expect(existsSync(join(dir, "workspace/out.txt"))).toBe(false);
  });

  it.each([request, "请根据 private.csv 汇总销售额，把汇总结果作为附件发给我。"])("rejects private input files during correction for %s", async text => {
    const { hub, dir } = await createHubFixture({
      enableLocalEnv: true, orchestrator: ["已发。", toolTurn("kulo_publish_asset", { path: "private.csv" }), "已重发。"],
    });
    writeFileSync(join(dir, "workspace/private.csv"), "unrelated");
    const save = vi.spyOn(hub.uploads, "saveUploadStream");
    await sendAndWait(hub, text);
    expect(save).not.toHaveBeenCalled();
    expect(await files(hub)).toHaveLength(0);
    expect((await waitForTopicSettled(hub)).messages.at(-1)?.text).toContain("未送达");
  });

  it.each(["只需文字预览，不要生成文件或发送附件。", "把 result.csv 只保存在本地。", "文件先留着，不要发附件。"])(
    "rejects path imports before saving any bytes for %s", async text => {
    const { hub, dir } = await createHubFixture({
      enableLocalEnv: true, orchestrator: [
        toolTurn("tool_search", { query: "kulo_publish_asset", limit: 3 }), pub(), "已预览。",
      ],
    });
    writeFileSync(join(dir, "workspace/result.csv"), csv);
    const save = vi.spyOn(hub.uploads, "saveUploadStream");
    await sendAndWait(hub, text);
    expect(save).not.toHaveBeenCalled();
    expect(await files(hub)).toHaveLength(0);
    expect((await waitForTopicSettled(hub)).messages.map(m => m.text).filter(Boolean)).toEqual([text, "已预览。"]);
  });

  it("can recover a newly written output without writing it twice", async () => {
    const { hub, api } = await createHubFixture({
      enableLocalEnv: true, http: true, orchestrator: [
        toolTurn("write", { path: "result.csv", content: csv }), "已保存在本地。", pub(), "已附上。",
      ],
    });
    await sendAndWait(hub, "请生成一份统计表并作为附件发给我。");
    const sent = await files(hub);
    expect(sent).toHaveLength(1);
    expect((await api!.get(sent[0]!.url)).text).toBe(csv);
  });

  it("offers one chance to publish an existing result and hides failed claims and internal messages", async () => {
    const { hub, dir, api } = await createHubFixture({
      enableLocalEnv: true, http: true, orchestrator: ["已经发给你了。", pub(), "已核对并发出。"],
    });
    writeFileSync(join(dir, "workspace/result.csv"), csv);
    await sendAndWait(hub, request);
    const { messages } = await waitForTopicSettled(hub);
    expect(messages.filter(m => m.role === "user").map(m => m.text)).toEqual([request]);
    expect(messages.map(m => m.text)).not.toContain("已经发给你了。");
    expect(messages.at(-1)?.text).toBe("已核对并发出。");
    const sent = await files(hub);
    expect(sent).toHaveLength(1);
    expect((await api!.get(sent[0]!.url)).text).toBe(csv);
  });

  it("does not count another call to publish the same file twice, and permits a new requested resend", async () => {
    const { hub, dir } = await createHubFixture({ enableLocalEnv: true, orchestrator: [pub(), pub(), "已发送。", pub(), "已重发。"] });
    writeFileSync(join(dir, "workspace/result.csv"), csv);
    await sendAndWait(hub, request);
    expect(await files(hub)).toHaveLength(1);
    await sendAndWait(hub, "请再次把这份文件作为附件发送给我。");
    expect(await files(hub)).toHaveLength(2);
  });

  it("shares a verified delivery between the original request and its asynchronous member return", async () => {
    const models = [{ id: "test-model" }, { id: "member-api" }];
    let memberId = "", assetId = "", sawRelay = false;
    const receipts: unknown[] = [];
    const { hub } = await createHubFixture({
      enableLocalEnv: true,
      config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } }, scripted: { models },
      worker: csvAssignment(() => memberId, receipts),
      orchestrator: [
        () => toolTurn("kulo_dispatch", {
          command_id: "table", title: "汇总", scope: "生成表格", inline_wait_ms: 0,
        }),
        async () => {
          assetId = await waitFor(async () => {
            const state = await hub.harness.snapshot(KuloStateDoc, BG);
            const ticket = Object.values(state!.tickets).find(t => t.executionRoute?.kind === "own");
            return ticket?.finalRelay?.state === "submitted" && ticket.latestReport?.attachments?.[0]?.id;
          });
          return toolTurn("kulo_publish_asset", { asset_id: assetId });
        },
        "汇总表已发送。",
        ctx => {
          sawRelay = allUserText(ctx).includes("KULO_WORKER_RELAY");
          return toolTurn("kulo_publish_asset", { asset_id: assetId });
        },
        "已核对。",
      ],
    });
    memberId = (await hub.collaboration.saveAgent({
      instructions: "统计", name: "Coder", memory: "", assistant: { defaultProvider: "openai", defaultModel: "member-api", thinkingLevel: "off" },
    })).id;
    await sendAndWait(hub, "委托 Coder 汇总书籍，把他生成的原件作为附件发给我。");
    const { messages } = await waitForTopicSettled(hub, "root", () => sawRelay);
    expect(messages.map(m => m.text)).toContain("汇总表已发送。");
    expect(messages.map(m => m.text)).toContain("已核对。");
    expect(receipts).toEqual([[assetId], [assetId]]);
    expect(await files(hub)).toMatchObject([{ id: assetId }]);
  });

  it("does not credit a previous delivery or an unverified local path and bounds recovery", async () => {
    const { hub, dir, scripted } = await createHubFixture({
      enableLocalEnv: true, orchestrator: [pub(), "已发送。", "已发附件。", "文件在本地，已经发给你了。"],
    });
    writeFileSync(join(dir, "workspace/result.csv"), csv);
    await sendAndWait(hub, request);
    await sendAndWait(hub, request);
    const { messages } = await waitForTopicSettled(hub);
    expect(messages.at(-1)?.text).toContain("未送达");
    expect(messages.map(m => m.text)).not.toContain("已发附件。");
    expect(await files(hub)).toHaveLength(1);
    expect(scripted!.calls.filter(c => c.role === "orchestrator")).toHaveLength(4);
  });

  it("lets the model discuss a quoted attachment but never credits it as a resend", async () => {
    const { hub, dir, scripted } = await createHubFixture({
      enableLocalEnv: true, orchestrator: [pub(), "已发送。", "一共两册。", "已发送。", "已发送。"],
    });
    writeFileSync(join(dir, "workspace/result.csv"), csv);
    await sendAndWait(hub, request);
    const file = (await hub.getTopicView("root")).messages.find(m => m.parts?.some(p => "assetId" in p));
    const replyTo = { messageId: file!.id, role: "assistant" as const, text: "这份表格" };
    await sendAndWait(hub, "已发附件中的书有多少？", { replyTo });
    expect((await hub.getTopicView("root")).messages.at(-1)?.text).toBe("一共两册。");
    expect(scripted!.calls.filter(c => c.role === "orchestrator")).toHaveLength(3);
    await sendAndWait(hub, "请再发附件给我。", { replyTo });
    expect((await hub.getTopicView("root")).messages.at(-1)?.text).toContain("未送达");
    expect(await files(hub)).toHaveLength(1);
  });

  it("rechecks the published bytes and refuses a corrupted file even if it kept its size", async () => {
    const { hub, dir } = await createHubFixture({ enableLocalEnv: true, orchestrator: [pub(), ctx => {
      const result = JSON.parse(toolResultText(allToolResults(ctx, "kulo_publish_asset").at(-1)));
      const file = hub.uploads.getUpload(result.id)!;
      writeFileSync(file.filePath, csv.replace("2", "9"));
      return "已发送，无误。";
    }, "已确认送达。"] });
    writeFileSync(join(dir, "workspace/result.csv"), csv);
    await sendAndWait(hub, request);
    const { messages } = await waitForTopicSettled(hub);
    expect(messages.at(-1)?.text).toContain("未送达");
    expect(messages.map(m => m.text)).not.toContain("已发送，无误。");
  });

  it("uses the native turn ID to verify and deduplicate managed attachments", async () => {
    const { hub } = await createHubFixture({ orchestrator: "暂时无法发送。" });
    await sendAndWait(hub, request);
    const { conversationId, messages } = await waitForTopicSettled(hub);
    const turn = { conversationId, inputEntryIds: [messages.find(m => m.role === "user")!.id] };
    const deps = { harness: hub.harness, uploads: hub.uploads };
    expect(await checkedNativeAnswer(deps, turn, "已送达。")).toContain("未送达");
    const asset = hub.uploads.saveUpload({ name: "result.csv", mimeType: "text/csv", bytes: Buffer.from(csv), ownerId: `agent:${conversationId}` });
    for (const callId of ["first", "second"]) await hub._rt.capAssembly!.mainBrainCapabilities.present!({
      ...turn, callId, topicId: "root", envId: "local", markPrivateHealth: () => {},
    }, { action: "publish_asset", asset_id: asset.id });
    expect(await files(hub)).toMatchObject([{ id: asset.id }]);
    expect(await checkedNativeAnswer(deps, turn, "已送达。")).toBe("已送达。");
    await sendAndWait(hub, request);
    const next = (await waitForTopicSettled(hub)).messages.findLast(m => m.role === "user")!;
    expect(await checkedNativeAnswer(deps, { conversationId, inputEntryIds: [next.id] }, "已送达。")).toContain("未送达");
  });

  it.each([
    { reply: "附件已经送达。", publish: true },
    { reply: "回传查询失败，暂时无法发送附件。", publish: true },
    { reply: "附件已经送达。", publish: false },
  ])("requires a receipt for a reviewed member original after $reply (publish=$publish)", async ({ reply, publish }) => {
    const models = [{ id: "test-model" }, { id: "member-api" }];
    let memberId = "", assetId = "", inspection = "", receipt = "", wrongId = "", denied = false;
    const { hub, api, scripted } = await createHubFixture({
      http: true, enableLocalEnv: true,
      config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } }, scripted: { models },
      worker: csvAssignment(() => memberId),
      orchestrator: [
        () => toolTurn("kulo_dispatch", {
          command_id: "compile", title: "汇总", scope: "生成 CSV 文件", inline_wait_ms: 0,
        }),
        "已交给 Coder。",
        ctx => {
          const manifest = allUserText(ctx).split("\n").find(l => l.trim().startsWith('[{"asset_id"'));
          assetId = manifest ? JSON.parse(manifest)[0].asset_id : "";
          return reply;
        },
        () => toolTurn("kulo_publish_asset", { asset_id: wrongId }),
        ctx => {
          denied = allToolResults(ctx, "kulo_publish_asset").at(-1)?.isError === true;
          return toolTurn("kulo_inspect_asset", { asset_id: assetId });
        },
        ctx => {
          inspection = toolResultText(allToolResults(ctx, "kulo_inspect_asset").at(-1));
          return publish ? toolTurn("kulo_publish_asset", { asset_id: assetId }) : "已发出原件。";
        },
        ctx => {
          receipt = toolResultText(allToolResults(ctx, "kulo_publish_asset").at(-1));
          return toolTurn("kulo_publish_asset", { asset_id: assetId });
        },
        "已发出原件。",
      ],
    });
    const coder = await hub.collaboration.saveAgent({
      instructions: "统计", name: "Coder", memory: "", assistant: { defaultProvider: "openai", defaultModel: "member-api", thinkingLevel: "off" },
    });
    memberId = coder.id;
    wrongId = hub.uploads.saveUpload({ name: "result.csv", mimeType: "text/csv", ownerId: "agent:1", bytes: Buffer.from("wrong") }).id;
    await sendAndWait(hub, "请委托 Coder 汇总商品，把他生成的原件作为附件发给我。");
    const { messages } = await waitForTopicSettled(hub, "root", () => !!assetId);
    expect(messages.map(m => m.text)).toContain("已交给 Coder。");
    expect(messages.map(m => m.text)).not.toContain(reply);
    expect(denied).toBe(true);
    expect(JSON.parse(inspection)).toMatchObject({ text: csv, inspection: "text" });
    const sent = await files(hub);
    if (publish) {
      expect(JSON.parse(receipt)).toMatchObject({ status: "published", id: assetId });
      expect(sent).toMatchObject([{ id: assetId }]);
      expect((await api!.get(sent[0]!.url)).text).toBe(csv);
      expect(messages.at(-1)?.text).toBe("已发出原件。");
    } else {
      expect(sent).toHaveLength(0);
      expect(messages.map(m => m.text)).not.toContain("已发出原件。");
      expect(messages.at(-1)?.text).toContain("未送达");
    }
    expect(await files(hub, coder.topicId)).toHaveLength(0);
    const tickets = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    expect(tickets).toHaveLength(2);
    const child = tickets.find(t => t.role === memberId)!;
    expect(child.executionRoute).toMatchObject({ kind: "assignment", accepted: { runEpoch: child.runEpoch } });
    expect(child.finalRelay).toBeUndefined();
    expect(scripted!.calls.filter(c => c.role === "worker" && c.modelId === "member-api")).toHaveLength(2);
  });

  it("honors model-chosen display names on asset_id publication and keeps original name when withheld", async () => {
    expect(resolvePublishedDisplayName("小米手机设置截图", { name: "android-1234.jpg", mimeType: "image/jpeg" })).toBe("小米手机设置截图.jpg");
    expect(resolvePublishedDisplayName("小米手机设置截图.jpg", { name: "android-1234.jpg", mimeType: "image/jpeg" })).toBe("小米手机设置截图.jpg");
    expect(resolveGeneratedMediaName("猫咪海报", 0, 1, "png")).toBe("猫咪海报.png");
    expect(resolveGeneratedMediaName("猫咪海报.png", 1, 2, "png")).toBe("猫咪海报-2.png");

    const { hub, api } = await createHubFixture({ http: true, orchestrator: "暂时无法发送。" });
    await sendAndWait(hub, "请把截图发给我。");
    const { conversationId, messages } = await waitForTopicSettled(hub);
    const turn = { conversationId, inputEntryIds: [messages.find(m => m.role === "user")!.id] };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
    const raw = hub.uploads.saveUpload({ name: "android-c3eaf034-1234.jpg", mimeType: "image/jpeg", bytes: jpeg, ownerId: `agent:${conversationId}` });
    const published = await hub._rt.capAssembly!.mainBrainCapabilities.present!({
      ...turn, callId: "rename-pub", topicId: "root", envId: "local", markPrivateHealth: () => {},
    }, { action: "publish_asset", asset_id: raw.id, name: "小米手机设置截图" }) as { id: string; name: string; status: string };
    expect(published).toMatchObject({ id: raw.id, name: "小米手机设置截图.jpg", status: "published" });
    expect(await files(hub)).toMatchObject([{ id: raw.id, name: "小米手机设置截图.jpg" }]);
    const meta = await api!.get(`/api/uploads/${raw.id}/meta`);
    expect(JSON.parse(meta.text).attachment.name).toBe("小米手机设置截图.jpg");
    expect(await checkedNativeAnswer({ harness: hub.harness, uploads: hub.uploads }, turn, "已发原图。")).toBe("已发原图。");

    // A refused/withheld turn must not mutate the stored upload name.
    await sendAndWait(hub, "不要发附件，只在回复里说明。");
    const withheldTurn = { conversationId, inputEntryIds: [(await waitForTopicSettled(hub)).messages.findLast(m => m.role === "user")!.id] };
    const staged = hub.uploads.saveUpload({ name: "raw-temp.jpg", mimeType: "image/jpeg", bytes: jpeg, ownerId: `agent:${conversationId}` });
    await expect(hub._rt.capAssembly!.mainBrainCapabilities.present!({
      ...withheldTurn, callId: "withheld-rename", topicId: "root", envId: "local", markPrivateHealth: () => {},
    }, { action: "publish_asset", asset_id: staged.id, name: "不应改名.jpg" })).rejects.toThrow();
    expect(hub.uploads.getUpload(staged.id)?.record.name).toBe("raw-temp.jpg");
  });
});
