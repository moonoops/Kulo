import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ToolExecutionApi, Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { createAssetPublisher } from "../packages/hub/src/asset-publication.js";
import { inspectExecutionAsset } from "../packages/hub/src/execution-assets.js";
import { spillOversizedReport } from "../packages/hub/src/report-overflow.js";
import { workerRelayKey } from "../packages/hub/src/scheduler-relay.js";
import { ensureDefaultRootTopic, KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { canReadTicketFiles } from "../packages/hub/src/ticket-review.js";
import { canUseUploadSource } from "../packages/hub/src/upload-access.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { evaluateWorkVerification } from "../packages/hub/src/work-verification.js";
import { TINY_PNG, useTempDir } from "./helpers/temp-env.js";

function fixture() {
  const uploads = new KuloUploadStore(useTempDir("kulo-execution-assets"));
  const ownerId = "agent:12";
  const asset = uploads.saveUpload({ name: "test.txt", mimeType: "text/plain", bytes: Buffer.from("private result"), ownerId });
  uploads.bindAttachments([asset], "conversation:12", ownerId);
  uploads.bindAttachments([asset], "ticket:C", ownerId);
  const parent: TicketRecord = {
    id: "P", commandId: "p", title: "Parent", goal: "G", scope: "S", role: "kulo",
    status: "running", envId: "local", workspaceDir: "/parent", createdAt: 1, updatedAt: 1,
    originConversationId: 1, originTopicId: "root", workerConversationId: 11, runEpoch: 1,
    executionVersion: "member-v2", executionRoute: { version: 1, kind: "own", sourceEntryIds: [1], revision: 1, requiredMemberIds: ["neon"] },
    memberExecution: {
      version: 1, memberId: "kulo", authorId: "kulo", name: "Kulo", sourceEntryId: 1,
      assistant: { defaultModel: "test", thinkingLevel: "high" }, grantKey: "test",
      instructions: "", mode: "self", scope: "private",
    },
  };
  const child: TicketRecord = {
    ...parent, id: "C", commandId: "c", role: "neon", title: "Child", workerConversationId: 12, workspaceDir: "/child",
    status: "ready", latestReport: { state: "ready", at: 2, summary: "result", attachments: [asset] },
    executionRoute: { version: 1, kind: "assignment", parentId: "P", parentEpoch: 1, revision: 1 },
    memberExecution: { ...parent.memberExecution!, memberId: "neon", name: "Neon", mode: "delegated" },
  };
  const state: KuloDurableState = {
    nextTicketNumber: 3, tickets: { P: parent, C: child }, commandIndex: {}, conversationToTicket: { "11": "P", "12": "C" },
    slots: { holders: ["P"] }, workerArtifacts: { C: [asset] },
  };
  ensureDefaultRootTopic(state);
  const snapshot = async (doc: unknown) => doc === KuloStateDoc ? state : undefined;
  const tx = { doc: snapshot } as unknown as Tx;
  const api = { conversationId: 1, callId: "chat", snapshot } as unknown as ToolExecutionApi;
  const cards = { publishAsset: vi.fn(), publishAssetFailure: vi.fn() };
  const publish = createAssetPublisher({
    cards: () => cards as never, uploads, projects: () => ({} as never), envManager: {} as never,
    chatDevice: async () => { throw new Error("asset_id accessed a device"); }, protectedPaths: () => [], redact: s => s,
  });
  const input = { assetId: asset.id, path: "asset:" + asset.id };
  const sourceAllowed = () => canUseUploadSource({ state }, uploads.getUpload(asset.id)!.record) !== false;
  const route = child.executionRoute!;
  if (route.kind !== "assignment") throw new Error("missing assignment");
  route.receipt = { runEpoch: 1, key: workerRelayKey(child), receivedAt: 2 };
  const accepted = () => {
    child.verification = evaluateWorkVerification({ ticket: child, authorizationCurrent: true, now: 3 });
    expect(child.verification.verdict).toBe("accepted");
    route.accepted = { runEpoch: child.runEpoch, key: route.receipt!.key, at: 3, feedback: "verified" };
    state.workerArtifacts!.P = [asset];
  };
  const selected = () => {
    parent.status = "ready";
    parent.latestReport = { state: "ready", at: 4, summary: "verified", attachments: [asset] };
    parent.finalRelay = { runEpoch: 1, key: workerRelayKey(parent), state: "submitted", taskId: 5 };
  };
  const inspect = (args: Record<string, unknown> = {}, images?: boolean, inlineTextBytes?: number) =>
    inspectExecutionAsset(tx, uploads, parent, child, { asset_id: asset.id, ...args }, images, { inlineTextBytes });
  return { state, parent, child, route, uploads, asset, publish, input, sourceAllowed, tx, api, cards, accepted, selected, inspect };
}

describe("assignment assets", () => {
  it("denies source access even when the same chat has a stale reference", () => {
    const f = fixture();
    f.uploads.bindAttachments([f.asset], "conversation:1", "agent:12");
    expect(f.sourceAllowed()).toBe(false);
  });

  it("never treats a worker conversation alone as authorization for an unbound draft", async () => {
    const f = fixture();
    f.child.status = "waiting";
    delete f.child.latestReport;
    delete f.route.receipt;
    const draft = f.uploads.saveUpload({ name: "draft.txt", mimeType: "text/plain", bytes: Buffer.from("unfinished"), ownerId: "agent:12" });
    f.uploads.bindAttachments([draft], "conversation:12", "agent:12");
    const input = { assetId: draft.id, path: "asset:" + draft.id };
    await expect(f.publish.inspectAsset(input, f.api, ctx)).rejects.toMatchObject({ status: 403 });
    const record = f.uploads.getUpload(draft.id)!.record;
    const access = (task?: string) => canUseUploadSource({ state: f.state }, record, false, task);
    expect(access()).toBe(false);
    expect(access(f.parent.id)).toBe(false);
    expect(access(f.child.id)).toBeUndefined();
    f.route.parentEpoch++;
    expect(access(f.child.id)).toBe(false);
  });

  it("refuses original chat inspection and publication before review", async () => {
    const f = fixture();
    const read = vi.spyOn(f.uploads, "readUploadBytes");
    await expect(f.publish.inspectAsset(f.input, f.api, ctx)).rejects.toMatchObject({ status: 403 });
    await expect(f.publish(f.input, f.api, ctx)).rejects.toMatchObject({ status: 403 });
    expect(read).not.toHaveBeenCalled();
    expect(f.cards.publishAsset).not.toHaveBeenCalled();
  });

  it("does not expose assignment workspace files through a direct task detail request", () => {
    const f = fixture();
    for (const personal of [false, true]) {
      expect(canReadTicketFiles({ state: f.state }, f.child, personal)).toBe(false);
    }
  });

  it("fails closed when a v2 route disappears or the working conversation is rebound", async () => {
    const f = fixture();
    f.state.conversationToTicket["12"] = "different";
    await expect(f.inspect()).rejects.toMatchObject({ status: 403 });
    f.state.conversationToTicket["12"] = f.child.id;
    delete f.child.executionRoute;
    expect(f.sourceAllowed()).toBe(false);
    await expect(f.inspect()).rejects.toMatchObject({ status: 403 });
  });

  it("blocks automatic path publication before touching a worker whose route is missing", async () => {
    const f = fixture();
    delete f.child.executionRoute;
    const createWorkerExecutionEnv = vi.fn();
    const descriptor = {rootDir: "/", platform: "darwin"} as never;
    const publish = createAssetPublisher({
      cards: () => f.cards as never, uploads: f.uploads, projects: () => ({} as never),
      envManager: {getEnvDescriptor: () => descriptor, createWorkerExecutionEnv} as never,
      chatDevice: async () => ({ok: true, envId: "local", via: "hub", descriptor}),
      protectedPaths: () => [], redact: s => s,
    });
    await expect(publish({path: "/child/test.txt"}, f.api, ctx)).rejects.toMatchObject({ status: 403 });
    expect(createWorkerExecutionEnv).not.toHaveBeenCalled();
    expect(f.cards.publishAsset).not.toHaveBeenCalled();
  });

  it("detects same-size modified content and missing files before returning any data", async () => {
    const f = fixture();
    const read = vi.spyOn(f.uploads, "readUploadBytes");
    read.mockReturnValueOnce(Buffer.from("altered result"));
    await expect(f.inspect()).rejects.toMatchObject({ status: 409 });
    read.mockImplementationOnce(() => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); });
    await expect(f.inspect()).rejects.toMatchObject({ status: 404 });
  });

  it("prevents a split Unicode character from producing a stuck review cursor", async () => {
    const f = fixture();
    const page = f.uploads.saveUpload({ name: "review.txt", mimeType: "text/plain", bytes: Buffer.from("🐟x"), ownerId: "agent:12" });
    f.uploads.bindAttachments([page], "ticket:C", "agent:12");
    f.child.latestReport!.attachments = [page];
    f.route.receipt!.key = workerRelayKey(f.child);
    await expect(f.inspect({ asset_id: page.id, limit: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(f.inspect({ asset_id: page.id, offset: 1 })).rejects.toMatchObject({ status: 416 });
    await expect(f.inspect({ asset_id: page.id, limit: 2 })).resolves.toMatchObject({ text: "🐟", nextOffset: 2 });
  });

  it("provides bounded evidence only to the current coordinator without granting it any scopes", async () => {
    const f = fixture();
    await expect(f.inspect({ offset: 8, limit: 3 })).resolves.toMatchObject({ text: "res", nextOffset: 11, truncated: true });
    await expect(f.inspect({ limit: 24_001 })).rejects.toMatchObject({ status: 400 });
    await expect(f.inspect({ asset_id: "other" })).rejects.toMatchObject({ status: 403 });
    expect(f.uploads.getUpload(f.asset.id)?.record.referenceScopes).toEqual(["conversation:12", "ticket:C"]);
    f.route.parentEpoch++;
    await expect(f.inspect()).rejects.toMatchObject({ status: 403 });
    f.route.parentEpoch--;
    f.child.latestReport!.summary = "different";
    await expect(f.inspect()).rejects.toMatchObject({ status: 403 });
  });

  it("fits member pages in the actual reply and revalidates each continuation", async () => {
    const f = fixture();
    const body = "回执 🐟".repeat(6000);
    const item = f.uploads.saveUpload({ name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from(body), ownerId: "agent:12" });
    f.uploads.bindAttachments([item], "ticket:C", "agent:12");
    f.child.latestReport!.attachments = [item];
    f.route.receipt!.key = workerRelayKey(f.child);
    const page = await f.inspect({ asset_id: item.id }, false, 700) as { nextOffset: number; text: string };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(700);
    expect(page.nextOffset).toBeGreaterThan(0);
    expect(page.text).toBe(body.slice(0, page.nextOffset));
    expect(page).not.toHaveProperty("asset.url");
    const whole = await f.inspect({ asset_id: item.id, limit: 131_072 }, false, 128 * 1024);
    expect(whole).toMatchObject({ text: body, nextOffset: null, truncated: false });
    expect(whole).not.toHaveProperty("asset.url");
    await expect(f.inspect({ asset_id: item.id, limit: 131_073 }, false, 128 * 1024)).rejects.toMatchObject({ status: 400 });
    f.route.parentEpoch++;
    await expect(f.inspect({ asset_id: item.id, offset: page.nextOffset }, false, 700)).rejects.toMatchObject({ status: 403 });
  });

  it("reads this report's internal overflow as text without granting access in the source chat", async () => {
    const f = fixture();
    f.child.latestReport = spillOversizedReport({
      uploads: f.uploads, ticketId: f.child.id, runEpoch: 1, version: 1,
      ownerConversationId: 12, originConversationId: 1,
      report: { ...f.child.latestReport!, deliverable: "sample".repeat(24000) },
    });
    f.route.receipt!.key = workerRelayKey(f.child);
    const id = f.child.latestReport.overflowAsset!.id;
    const page = await f.inspect({ asset_id: id, limit: 6 });
    expect(page).toMatchObject({ internalOnly: true, text: "sample", nextOffset: 6 });
    expect(page).not.toHaveProperty("asset");
    const next = await f.inspect({ asset_id: id, offset: 6 }, false, 640);
    expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(640);
    expect(next).toMatchObject({ internalOnly: true, offset: 6, truncated: true });
    expect(next).not.toHaveProperty("asset");
    expect(canUseUploadSource({ state: f.state }, f.uploads.getUpload(id)!.record)).toBe(false);
  });

  it.each(["cleared", "old run", "other assignment", "another member"])(
    "does not treat a previous page as a grant after %s", async scenario => {
      const f = fixture();
      await expect(f.inspect({ limit: 2 })).resolves.toMatchObject({ nextOffset: 2 });
      if (scenario === "cleared") f.state.topics!.root!.deletedAt = Date.now();
      if (scenario === "old run") f.child.runEpoch++;
      if (scenario === "other assignment") f.route.parentId = "different";
      if (scenario === "another member") {
        const peer = f.uploads.saveUpload({ name: f.asset.name, mimeType: "text/plain", bytes: Buffer.from("other"), ownerId: "agent:15" });
        f.uploads.bindAttachments([peer], "ticket:peer", "agent:15");
        f.child.latestReport!.attachments = [peer];
        f.route.receipt!.key = workerRelayKey(f.child);
      }
      const read = vi.spyOn(f.uploads, "readUploadBytes");
      const asset_id = f.child.latestReport!.attachments![0]!.id;
      await expect(f.inspect({ asset_id, offset: 2 })).rejects.toMatchObject({ status: 403 });
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("distinguishes receiving a screenshot from receiving only its metadata", async () => {
    const f = fixture();
    const img = f.uploads.saveUpload({ name: "preview.png", mimeType: "image/png", bytes: TINY_PNG, ownerId: "agent:12" });
    f.uploads.bindAttachments([img], "ticket:C", "agent:12");
    f.child.latestReport!.attachments = [img];
    f.route.receipt!.key = workerRelayKey(f.child);
    await expect(f.inspect({ asset_id: img.id }, true)).resolves.toMatchObject({ __kuloMcpContent: "multimodal-v1" });
    const meta = await f.inspect({ asset_id: img.id }, false);
    expect(meta).toMatchObject({ contentProvided: false, note: expect.stringContaining("视觉核验") });
    expect(meta).not.toHaveProperty("images");
    expect(meta).not.toHaveProperty("asset.url");
  });

  it("requires both a current acceptance and the root's actual return to the original chat", async () => {
    const f = fixture();
    f.accepted();
    expect(f.sourceAllowed()).toBe(false);
    f.selected();
    expect(f.sourceAllowed()).toBe(true);
    await expect(f.publish.inspectAsset(f.input, f.api, ctx)).resolves.toMatchObject({ details: { text: "private result" } });
    f.parent.finalRelay!.state = "pending";
    expect(f.sourceAllowed()).toBe(false);
    f.parent.finalRelay!.state = "submitted";
    f.route.accepted!.key = "forged";
    expect(f.sourceAllowed()).toBe(false);
    f.route.accepted!.key = f.route.receipt!.key;
    f.child.runEpoch++;
    expect(f.sourceAllowed()).toBe(false);
  });

  it("rejects stale, unselected and path-based files even after a parent acknowledges a child", async () => {
    const f = fixture();
    f.accepted();
    f.selected();
    f.parent.latestReport!.attachments = [];
    f.parent.finalRelay!.key = workerRelayKey(f.parent);
    expect(f.sourceAllowed()).toBe(false);
    await expect(f.publish({ path: "/child/test.txt", ticketId: f.child.id }, f.api, ctx)).rejects.toMatchObject({ status: 403 });
    expect(f.cards.publishAsset).not.toHaveBeenCalled();
  });
});
