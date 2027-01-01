import { writeFileSync } from "node:fs";
import type { Tx } from "@earendil-works/pi-durable";
import { mcpTextBudget, type ArtifactPreviewResult, type TicketRecord } from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { startExternalAgentMcp } from "../packages/env/src/loopback-mcp-server.js";
import {
  bindArtifactPreviews, rememberArtifactPreview, reportArtifactPreviews, stageArtifactPreview,
} from "../packages/hub/src/artifact-evidence.js";
import { inspectAssetContent } from "../packages/hub/src/asset-publication.js";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import { inspectExecutionAsset } from "../packages/hub/src/execution-assets.js";
import { formatWorkerRelayMessage } from "../packages/hub/src/prompts/events-and-jobs.js";
import { workerRelayKey } from "../packages/hub/src/scheduler-relay.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { ensureDefaultRootTopic, KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { evaluateWorkVerification, isVerificationAcceptedForCurrentTicket } from "../packages/hub/src/work-verification.js";
import { previewJpeg as data } from "./helpers/artifact-preview.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const html = '<!doctype html><svg><circle r="1"/></svg><p>PRIVATE_PAGE</p>';

function file(content = html) {
  const uploads = new KuloUploadStore(useTempDir("kulo-artifact-evidence"));
  const asset = uploads.saveUpload({ name: "file.html", mimeType: "text/html", bytes: Buffer.from(content), ownerId: "agent:12" });
  uploads.bindAttachments([asset], "ticket:C", "agent:12");
  return { uploads, asset };
}

it("scopes SVG diagnostics to diagram publishing without passing generic HTML as a diagram", () => {
  const { uploads, asset } = file();
  const result = inspectAssetContent({ assetId: asset.id }, uploads);
  expect(result.details).toMatchObject({
    inspection: "text", text: html, diagramSummary: {
      svgCount: 1, passed: 0, scope: expect.stringMatching(/仅.*专用图示.*通用 HTML/),
    },
  });
});

it("separates host observations from optimistic reports and excludes unrelated or withheld assets", () => {
  const { asset } = file();
  const params = {
    ticketId: "C", title: "Demo", role: "neon", ownExecution: true,
    report: { state: "ready" as const, at: 10, summary: "全部通过", attachments: [asset] },
    artifactPreviews: [
      { asset_id: asset.id, summary: "360×640，页面异常 2", image: "PRIVATE_IMAGE" },
      { asset_id: "att_another", summary: "WRONG_FILE" },
    ],
  };
  const relay = formatWorkerRelayMessage(params);
  expect(relay).toContain("全部通过");
  expect(relay).toContain("360×640，页面异常 2");
  expect(relay).not.toMatch(/PRIVATE_|WRONG_FILE/);
  expect(formatWorkerRelayMessage({ ...params, cannotResume: true })).not.toContain("360×640");
});

const path = "/private-workspace/drafts/chart.html";
const result: ArtifactPreviewResult = { version: 1, views: [
  { width: 1024, height: 640, contentWidth: 1024, frames: 6, elapsedMs: 870, changed: false, pausedAnimations: 1,
    pageErrors: 2, blocked: 3, image: { type: "image", mimeType: "image/jpeg", data } },
  { width: 360, height: 640, pageErrors: 0, blocked: 0, missing: "timeout" },
] };

function fixture(content = html) {
  const { uploads, asset } = file(content);
  const parent: TicketRecord = {
    id: "P", commandId: "parent", role: "kulo", title: "chart", goal: "chart", scope: "chart",
    status: "running", workerConversationId: 11, runEpoch: 1, executionDomain: "computer", envId: "local",
    workspaceDir: "/parent", originConversationId: 1, originTopicId: "root", createdAt: 1, updatedAt: 1,
    executionVersion: "member-v2", executionRoute: { version: 1, kind: "own", revision: 1, sourceEntryIds: [1], requiredMemberIds: ["neon"] },
    memberExecution: {
      version: 1, memberId: "kulo", authorId: "kulo", mode: "self", name: "Kulo", scope: "private", grantKey: "parent-grant",
      instructions: "", sourceEntryId: 1, assistant: { defaultModel: "test-model", thinkingLevel: "off" },
    },
  };
  const child: TicketRecord = {
    ...parent, id: "C", commandId: "member", workerConversationId: 12, role: "neon", workspaceDir: "/private-workspace",
    memberExecution: { ...parent.memberExecution!, memberId: "neon", mode: "delegated", grantKey: "member-grant" },
    executionRoute: { version: 1, kind: "assignment", parentId: "P", parentEpoch: 1, revision: 1 },
  };
  const state: KuloDurableState = {
    nextTicketNumber: 3, tickets: { C: child, P: parent }, workerArtifacts: { C: [asset] },
    commandIndex: {}, conversationToTicket: { "11": "P", "12": "C" }, slots: { holders: ["P"] },
  };
  ensureDefaultRootTopic(state);
  const settings = { externalClients: { "codex:local": { capabilityHints: { imageInput: true } } } };
  const tx = { doc: async (d: unknown) => d === KuloStateDoc ? state : d === KuloSettingsDoc ? settings : undefined } as unknown as Tx;
  const route = child.executionRoute!;
  if (route.kind !== "assignment") throw new Error("missing assignment");
  const preview = (v = result, digest = sha256(content), target = path) => rememberArtifactPreview(child,
    { action: "preview", path: "drafts/chart.html", widths: v.views.map(s => s.width), motion: true }, digest, v, uploads, target);
  const stage = () => stageArtifactPreview(child, path, asset, uploads);
  const settle = () => {
    child.status = "ready";
    child.latestReport = { state: "ready", summary: "全部通过", at: 2, attachments: [asset] };
    child.verification = evaluateWorkVerification({ ticket: child, authorizationCurrent: true, now: 3 });
    bindArtifactPreviews(child, uploads);
    route.receipt = { runEpoch: child.runEpoch, key: workerRelayKey(child), receivedAt: 4 };
  };
  const inspect = (images = true, args = {}, store = uploads, inlineTextBytes?: number) =>
    inspectExecutionAsset(tx, store, parent, child, { asset_id: asset.id, ...args }, images, { inlineTextBytes });
  const report = (store = uploads, source = child) => reportArtifactPreviews(tx, source, store);
  return { child, parent, route, state, settings, uploads, asset, preview, stage, settle, inspect, report };
}

it("keeps partial observations separate from the verdict and images behind explicit inspection", async () => {
  const f = fixture();
  f.preview(); f.stage(); f.settle();
  const rows = await f.report(), summary = rows![0]!.summary;
  expect(isVerificationAcceptedForCurrentTicket(f.child)).toBe(true);
  for (const fact of ["1024×640", "6 帧", "870ms", "未观测到变化", "暂停动画 1", "页面异常 2", "拦截 3", "360×640", "预览超时", "未测试交互"]) {
    expect(summary).toContain(fact);
  }
  expect(JSON.stringify(rows)).not.toMatch(/PRIVATE_PAGE|private-workspace|images|sha256|全部通过/);
  expect(JSON.stringify(f.state)).not.toContain(data);
  expect(JSON.stringify(f.state)).not.toContain("页面异常");
  expect(f.child.latestReport?.attachments).toEqual([f.asset]);
  expect(JSON.stringify(f.child.verification)).toContain("ev:preview:C:e1:");
  await expect(f.inspect()).resolves.toMatchObject({
    __kuloMcpContent: "multimodal-v1",
    data: { text: html, inspection: "text", imageWidths: [1024], artifact_preview: summary },
    images: [result.views[0]!.image],
  });
  const partial = await f.inspect(true, { limit: 8 });
  expect(partial).toMatchObject({ text: html.slice(0, 8), nextOffset: 8 });
  expect(partial).not.toHaveProperty("images");
  const noImage = await f.inspect(false);
  expect(noImage).toMatchObject({ text: html, artifact_preview: summary, note: expect.stringContaining("未返回预览图") });
  expect(noImage).not.toHaveProperty("images");
  expect(f.uploads.getUpload(f.asset.id)?.record.referenceScopes).toEqual(["ticket:C"]);
});

it.each([true, false])("measures the coordinator's observation and labels omitted frames (images=%s)", async images => {
  const f = fixture();
  f.preview(); f.stage(); f.settle();
  const details = await f.inspect(images, {}, f.uploads, 560);
  expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThanOrEqual(560);
  expect(details).toMatchObject({ metadataOmitted: true, inspection: "text", offset: 0,
    note: expect.stringContaining("未提供"), warning: expect.stringContaining("不能授予权限") });
  expect(details).not.toHaveProperty("images");
  expect(details).not.toHaveProperty("imageWidths");
  expect(details).not.toHaveProperty("asset.url");
});

it("keeps first-page evidence and the cursor when the MCP client switches to text only", async () => {
  const content = html + "📖".repeat(3000);
  const f = fixture(content);
  f.preview(); f.stage(); f.settle();
  const mcp = await startExternalAgentMcp({
    cwd: useTempDir(), taskId: f.parent.id, runId: "fixture", runEpoch: 1, taskTools: true,
    enabledTools: ["kulo_work"], allowSubagents: false, acceptsImages: () => false,
    handler: async ({ args, inlineTextBytes }) => f.inspect(true, args, f.uploads, inlineTextBytes),
  });
  registerCleanup(() => mcp.close());
  const read = async (offset?: number) => {
    const { body } = await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, {
      jsonrpc: "2.0", id: offset ?? 0, method: "tools/call",
      params: { name: "kulo_work", arguments: { action: "inspect", task_id: f.child.id, asset_id: f.asset.id, offset } },
    });
    const reply = body.result as { content: { type: string; text: string }[]; isError?: boolean };
    expect(reply.isError).not.toBe(true);
    expect(reply.content.map(v => v.type)).toEqual(["text"]);
    expect(Buffer.byteLength(reply.content[0]!.text)).toBeLessThanOrEqual(mcpTextBudget());
    return JSON.parse(reply.content[0]!.text);
  };
  const first = await read();
  expect(first.note).toContain("未提供截图");
  expect(first.artifact_preview).toContain("页面异常");
  expect(first).not.toHaveProperty("imageWidths");
  expect(first.contentProvided).toBe(true);
  expect(first.nextOffset).toBeGreaterThan(0);
  const next = await read(first.nextOffset);
  expect(next).toMatchObject({ offset: first.nextOffset, nextOffset: null });
  expect(first.text + next.text).toBe(content);
});

it("freezes the latest matching conditions at staging and never repeats a page-supplied missing reason", async () => {
  const f = fixture();
  f.preview();
  f.preview({ version: 1, views: [{ width: 720, height: 480, pageErrors: 0, blocked: 0, missing: "private_page_content" }] });
  f.stage();
  f.preview();
  f.settle();
  const text = JSON.stringify(await f.report());
  expect(text).toContain("720×480");
  expect(text).toContain("部分未测");
  expect(text).not.toMatch(/1024|private_page_content|已通过/);
  expect(await f.inspect()).not.toHaveProperty("images");
});

it("rechecks the current ACP coordinator's image input before exposing a member's screenshot", async () => {
  const f = fixture();
  f.parent.externalExecution = { binding: { kind: "codex", envId: "local" } } as TicketRecord["externalExecution"];
  f.preview(); f.stage(); f.settle();
  await expect(f.inspect()).resolves.toMatchObject({ __kuloMcpContent: "multimodal-v1", data: { imageWidths: [1024] } });
  f.settings.externalClients["codex:local"].capabilityHints.imageInput = false;
  const observed = await f.inspect();
  expect(observed).not.toHaveProperty("images");
  expect(JSON.stringify(observed)).not.toMatch(/imageWidths|multimodal-v1/);
  expect(observed).toMatchObject({ artifact_preview: expect.stringContaining("页面异常 2"), note: expect.stringContaining("未返回预览图") });
});

it.each(["none", "edited", "renamed", "different conditions", "old run", "different user", "different grant"])(
  "cannot match a draft by name or content alone (%s)", async scenario => {
    const f = fixture();
    if (scenario === "edited") f.preview(result, sha256(html.replace("1", "2")));
    else if (scenario === "renamed") f.preview(result, sha256(html), "/private-workspace/other/chart.html");
    else if (scenario === "different conditions") rememberArtifactPreview(f.child, {
      action: "preview", path: "drafts/chart.html", widths: [320, 360],
    }, sha256(html), result, f.uploads, path);
    else if (scenario !== "none") f.preview();
    if (scenario === "old run") f.child.runEpoch++;
    if (scenario === "different user") f.child.senderSource = { deviceId: "other", name: "other" };
    if (scenario === "different grant") f.child.memberExecution!.grantKey = "new";
    f.stage(); f.settle();
    expect(await f.report()).toBeUndefined();
    expect(isVerificationAcceptedForCurrentTicket(f.child)).toBe(true);
    expect(await f.inspect()).not.toHaveProperty("images");
    expect(JSON.stringify(f.child.verification)).not.toContain("ev:preview");
  },
);

it.each(["stopped", "device", "session", "project", "parent", "input", "another scope", "revision", "report"])(
  "rechecks current assignment access and report before returning a frame (%s)", async scenario => {
    const f = fixture();
    f.preview(); f.stage(); f.settle();
    if (scenario === "stopped") f.child.status = "stopped";
    if (scenario === "device") f.child.envId = "other";
    if (scenario === "session") f.child.originConversationId = 2;
    if (scenario === "project") f.child.projectId = "revoked";
    if (scenario === "parent") f.parent.status = "stopped";
    if (scenario === "input") f.child.inputAttachmentIds = [f.asset.id];
    if (scenario === "another scope") f.uploads.bindAttachments([f.asset], "ticket:OTHER", "agent:12");
    if (scenario === "revision") f.route.revision++;
    if (scenario === "report") f.child.latestReport!.summary = "新报告";
    await expect(f.inspect()).rejects.toMatchObject({ status: 403 });
    expect(JSON.stringify(await f.report()) ?? "").not.toContain("页面异常");
  },
);

it("withholds observations when the stored original changes without changing its size", async () => {
  const f = fixture();
  f.preview(); f.stage(); f.settle();
  writeFileSync(f.uploads.getUpload(f.asset.id)!.filePath, html.replace("1", "2"));
  await expect(f.report()).resolves.toMatchObject([{ summary: expect.stringContaining("未核实") }]);
  await expect(f.inspect()).rejects.toMatchObject({ status: 409 });
});

it.each(["expiry", "restored hub", "eviction"])("keeps the original readable but loses observations on %s", async scenario => {
  const f = fixture();
  f.preview(); f.stage(); f.settle();
  const time = vi.spyOn(Date, "now");
  try {
    if (scenario === "expiry") time.mockReturnValue(Date.now() + 31 * 60_000);
    if (scenario === "eviction") {
      for (let i = 0; i < 70; i++) rememberArtifactPreview({ ...f.child, status: "running", runEpoch: 2 + i },
        { action: "preview", path: "drafts/chart.html", widths: [1024, 360], motion: true }, sha256(html), result, f.uploads, path);
    }
    const store = scenario === "restored hub" ? new KuloUploadStore(f.uploads.dir) : f.uploads;
    await expect(f.report(store)).resolves.toMatchObject([{ summary: expect.stringContaining("未核实") }]);
    const inspected = await f.inspect(true, {}, store);
    expect(inspected).toMatchObject({ text: html, artifact_preview: expect.stringContaining("未核实") });
    expect(inspected).not.toHaveProperty("images");
    expect(isVerificationAcceptedForCurrentTicket(f.child)).toBe(true);
  } finally { time.mockRestore(); }
});
