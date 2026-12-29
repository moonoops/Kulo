import fs from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectRecord, TopicSummary } from "@kulo/protocol";
import { buildTicketDecisionCard } from "../packages/hub/src/action-confirmations.js";
import { createAssetPublisher } from "../packages/hub/src/asset-publication.js";
import { PendingChatAttachmentsDoc } from "../packages/hub/src/chat-attachment-deliveries.js";
import * as receipts from "../packages/hub/src/delivery-receipts.js";
import { MainBrainAcpRunner } from "../packages/hub/src/main-brain-acp-runner.js";
import { buildMainBrainDeltaContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { KuloProjectsDoc, type KuloProjectsState } from "../packages/hub/src/projects.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { KuloUiCards, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { makeUiFormCard } from "./helpers/domain-fixtures.js";
import { createHubFixture, seedKuloTicket, sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";
import { stubCleanHubEnv } from "./helpers/push-harness.js";

beforeEach(stubCleanHubEnv);
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const { hub, localEnvRoot, scripted, startHttpServer } = await createHubFixture({ enableLocalEnv: false, fallback: "ok" });
  const topic = await hub.createTopic("Alpha");
  const topicId = topic.id, id = "alpha";
  const update = (change: (ps: KuloProjectsState, t: TopicSummary) => void) => hub.harness.commit(async (tx) => {
    const current = (await tx.doc(KuloStateDoc)).topics![topicId]!;
    change(await tx.doc(KuloProjectsDoc), current);
  }, BG);
  const grant: ProjectRecord = {
    id, name: "Alpha", directoryId: "a-1", workspaceDir: localEnvRoot, deviceId: "offline-mac",
    grantRevision: 3, revision: 5, createdAt: 1, updatedAt: 1, notes: "",
  };
  await update((projects, t) => {
    projects.projects[id] = grant;
    t.projectId = id;
  });
  const att = hub.uploads.saveUpload({ name: "plan.txt", bytes: Buffer.from("sample data"), ownerId: "local" });
  const send = (requestId: string, targetDeviceId?: string) =>
    sendAndWait(hub, "hello", { topicId, requestId, attachments: [att], targetDeviceId, principalId: "local" });
  return { hub, topic, id, update, att, send, scripted, grant, startHttpServer };
}

describe("P0 chat admission checks", () => {
  const bad: Array<[string, string, (ps: KuloProjectsState, t: TopicSummary) => void]> = [
    ["device-only project", "project_data_policy_unsupported", (ps) => { ps.projects.alpha!.dataPolicy = "device_only"; }],
    ["deleted", "project_not_found", (ps) => { ps.projects.alpha!.deletedAt = 2; }],
    ["missing", "project_not_found", (ps) => { delete ps.projects.alpha; }],
    ["rebind in progress", "project_binding_pending", (ps) => {
      ps.bindings.alpha = { operationId: "rebind", revision: 2, grantRevision: 4, deviceId: "other", workspaceDir: "/elsewhere" };
    }],
    ["revoked", "project_directory_unavailable", (ps) => { ps.needsAuthorization.alpha = true; }],
    ["invalid directory", "project_directory_unavailable", (ps) => { ps.errors.alpha = "gone"; }],
    ["malformed revision", "project_directory_unavailable", (ps) => { ps.projects.alpha!.grantRevision = 0; }],
    ["stale target", "project_topic_device_locked", (_, t) => { t.targetDeviceId = "other"; }],
  ];
  for (const [label, code, change] of bad) {
    it("rejects " + label + " before input and attachment processing, including retry", async () => {
      const { hub, send, update, topic, scripted } = await fixture();
      await update(change);
      const process = vi.spyOn(hub.connectionManager, "processText");
      const bytes = vi.spyOn(hub.uploads, "readUploadBytes");
      await expect(send("blocked")).rejects.toMatchObject({ code });
      await expect(hub.retryTurn(topic.id, "retry-denied")).rejects.toMatchObject({ code });
      expect(process).not.toHaveBeenCalled();
      expect(bytes).not.toHaveBeenCalled();
      expect(scripted!.calls).toHaveLength(0);
      if (code === "project_data_policy_unsupported") await update((ps) => { delete ps.projects.alpha!.dataPolicy; });
      expect(await hub.hasSubmittedRequest(topic.id, "blocked")).toBe(false);
    });
  }

  it("rejects contradictory device overrides before mutating the topic", async () => {
    const { hub, send, topic } = await fixture();
    await expect(send("wrong-mac", "other")).rejects.toMatchObject({ code: "project_topic_device_locked" });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.topics?.[topic.id]?.targetDeviceId).toBeUndefined();
  });

  it("preserves accepted receipts, history and stop while blocking a revoked grant", async () => {
    const { hub, send, topic, update } = await fixture();
    await send("accepted");
    await update((ps) => { ps.needsAuthorization.alpha = true; });
    await send("accepted");
    const view = await hub.getTopicView(topic.id);
    expect(view.messages.filter((m) => m.requestId === "accepted")).toHaveLength(1);
    await expect(hub.abortForegroundTurn(topic.id)).resolves.toBeUndefined();
    await expect(send("new")).rejects.toMatchObject({ code: "project_directory_unavailable" });
  });

  it("rechecks grant and topic membership after async text preparation", async () => {
    const { hub, send, topic, update } = await fixture();
    const process = hub.connectionManager.processText.bind(hub.connectionManager);
    vi.spyOn(hub.connectionManager, "processText").mockImplementationOnce(async (...args) => {
      await update((ps) => { ps.projects.alpha!.grantRevision++; });
      return process(...args);
    }).mockImplementationOnce(async (...args) => {
      await update((_, t) => { t.projectId = null; });
      return process(...args);
    });
    const read = vi.spyOn(hub.uploads, "readUploadBytes");
    await expect(send("rebound")).rejects.toMatchObject({ code: "project_binding_changed" });
    await expect(hub.sendUserMessage("text only", { requestId: "moved", topicId: topic.id }))
      .rejects.toMatchObject({ code: "project_binding_changed" });
    expect(read).not.toHaveBeenCalled();
    expect(await hub.hasSubmittedRequest(topic.id, "moved")).toBe(false);
  });

  it("does not reuse a staged attachment after reauthorization or moving to a different project", async () => {
    const { hub, send, update, topic } = await fixture();
    const write = receipts.writeDeliveryReceipt;
    const fault = vi.spyOn(receipts, "writeDeliveryReceipt").mockImplementation(async (...args) => {
      await write(...args);
      if (args[1]?.action === "chat.send" && args[3] === "complete") throw new Error("disk full");
    });
    await expect(send("pending")).rejects.toThrow("disk full");
    fault.mockRestore();
    expect(Object.keys((await hub.harness.snapshot(PendingChatAttachmentsDoc, BG))!.messages)).toHaveLength(1);
    const read = vi.spyOn(hub.uploads, "readUploadBytes");
    await update((ps) => { ps.projects.alpha!.grantRevision++; });
    await expect(send("pending")).rejects.toMatchObject({ code: "project_binding_changed" });
    await update((_, t) => { t.projectId = null; });
    await expect(send("pending")).rejects.toMatchObject({ code: "project_binding_changed" });
    expect(read).not.toHaveBeenCalled();
    expect(await hub.hasSubmittedRequest(topic.id, "pending")).toBe(false);
  });

  it("does not regrant attachments from an inaccessible project to an unrelated chat", async () => {
    const { hub, att, topic, update } = await fixture();
    hub.uploads.bindAttachments([att], "conversation:" + topic.conversationId, "local");
    await update((ps) => { ps.needsAuthorization.alpha = true; });
    const read = vi.spyOn(hub.uploads, "readUploadBytes");
    await expect(sendAndWait(hub, "share", { topicId: "root", requestId: "copy", principalId: "other", attachments: [att] }))
      .rejects.toMatchObject({ code: "attachment_forbidden" });
    expect(read).not.toHaveBeenCalled();
  });

  it("pins the grant of a referenced source even when sending to an ordinary topic", async () => {
    const { hub, att, topic, update } = await fixture();
    hub.uploads.bindAttachments([att], "conversation:" + topic.conversationId, "local");
    const process = hub.connectionManager.processText.bind(hub.connectionManager);
    vi.spyOn(hub.connectionManager, "processText").mockImplementationOnce(async (...args) => {
      await update((ps) => { ps.projects.alpha!.grantRevision++; });
      return process(...args);
    });
    const read = vi.spyOn(hub.uploads, "readUploadBytes");
    const send = (requestId: string) => sendAndWait(hub, "share", { topicId: "root", requestId, principalId: "other", attachments: [att] });
    await expect(send("before-rebind")).rejects.toMatchObject({ code: "attachment_forbidden" });
    expect(read).not.toHaveBeenCalled();
    await expect(send("after-rebind")).resolves.toMatchObject({ status: "done" });
  });

  it("accepts a rename and rechecks permission before retrying a long turn", async () => {
    const { hub, send, topic, update } = await fixture();
    await send("initial");
    await update((ps) => {
      ps.projects.alpha!.name = "Renamed";
      ps.projects.alpha!.revision++;
    });
    await expect(send("renamed")).resolves.toBeDefined();
    await hub.harness.commit(async (tx) => {
      for (let i = 0; i < 42; i++) {
        await tx.appendEntry(topic.conversationId as ConversationId, { kind: "kulo.context-blocks", data: { epoch: i, blocks: [] } });
      }
    }, BG);
    await update((ps) => { ps.projects.alpha!.grantRevision++; });
    await expect(hub.retryTurn(topic.id, "revoked-retry")).rejects.toMatchObject({ code: "project_binding_changed" });
  });

  it("rechecks a delegated voice command before retry after a rebind", async () => {
    const { hub, topic, update } = await fixture();
    await sendAndWait(hub, "handoff", { topicId: topic.id, requestId: "voice", voiceDelegation: true });
    await update((ps) => { ps.projects.alpha!.grantRevision++; });
    await expect(hub.retryTurn(topic.id, "voice-retry")).rejects.toMatchObject({ code: "project_binding_changed" });
  });

  it("checks the original card before reauthorization and after a grant change", async () => {
    const { hub, topic, update, grant, scripted } = await fixture();
    const src = { conversationId: topic.conversationId, topicId: topic.id, callId: "request-details" };
    const card = await hub.uiCards.show(makeUiFormCard(), src);
    const args = { cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, commandId: "send-form", values: { name: "test" } };
    const auth = vi.spyOn(hub.projects, "ensureAuthorized").mockResolvedValue(grant);
    await update((ps) => { ps.needsAuthorization.alpha = true; });
    await expect(hub.submitUiAction(args)).rejects.toMatchObject({ code: "project_directory_unavailable" });
    expect(auth).not.toHaveBeenCalled();
    await update((ps) => { delete ps.needsAuthorization.alpha; });
    auth.mockImplementationOnce(async () => {
      await update((ps) => { ps.projects.alpha!.grantRevision++; });
      return grant;
    });
    await expect(hub.submitUiAction(args)).rejects.toMatchObject({ code: "project_binding_changed" });
    await expect(hub.uiCards.update({ ...makeUiFormCard("edited"), cardId: card.cardId, revision: card.revision },
      { ...src, callId: "update" })).rejects.toMatchObject({ code: "project_binding_changed" });
    expect((await hub.uiCards.get(card.cardId))?.status).toBe("ready");
    expect(scripted!.calls).toHaveLength(0);
  });

  it.each(["project", "assistant"])("pins the card submission and ACP queue to the grant before async effects (%s)", async change => {
    const { hub, topic, update, grant, scripted } = await fixture();
    await update((_, t) => {
      t.assistantRevision = 2;
      t.assistant = { defaultModel: "", thinkingLevel: "medium", mainBrain: {
        clientId: "antigravity:local", provider: "acp:antigravity", modelId: "neon", thinkingLevel: "medium",
      } };
    });
    const enqueue = vi.fn();
    const ui = new KuloUiCards({ harness: hub.harness, isAcpMainBrainActive: () => false, onAcpMainBrainCardTurn: enqueue });
    const actor = { conversationId: topic.conversationId };
    const card = await ui.show(makeUiFormCard(), { ...actor, topicId: topic.id, callId: "show-card" });
    const args = { cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, commandId: "send-form", values: { name: "test" } };
    await update((ps) => { ps.projects.alpha!.revision++; });
    await ui.submit(args, actor, { afterSubmitBeforeAcpTurn: async () => {
      await update((ps, t) => {
        if (change === "project") ps.projects.alpha!.grantRevision++;
        else {
          t.assistantRevision = 3;
          t.assistant!.mainBrain = { clientId: "pi:local", provider: "acp:pi", modelId: "test/astra", thinkingLevel: "medium" };
        }
      });
    } });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      expectedProjectScope: projectScopeKey(grant), topicId: topic.id, expectedAssistantRevision: 2,
    }));
    const entry = await hub.harness.commit((tx) => tx.entry(enqueue.mock.calls[0]![0].inputEntryId), BG);
    expect(entry).toMatchObject({ kind: KuloUserEntry.kind, data: { projectScope: projectScopeKey(grant), assistantRevision: 2 } });
    if (change === "assistant") {
      const external = vi.spyOn(hub.envManager, "requestExternalAgent");
      const runner = new MainBrainAcpRunner({
        harness: hub.harness, envManager: hub.envManager, getSettings: () => ({ model: { defaultModel: "" } }), onLiveChange: vi.fn(),
      });
      try {
        await runner.enqueueTurn(enqueue.mock.calls[0]![0]).done;
        expect(runner.getLiveOverlay(topic.conversationId)?.runFailure?.message).toContain("AI 已变更");
        expect(external).not.toHaveBeenCalled();
        expect(buildMainBrainDeltaContext({
          orderedEntries: [entry!], excludeEntryIds: new Set(), queuedInputEntryIds: new Set(), handover: true,
          resetSession: true, envs: [], redact: s => s,
        }).deltaPrefix).toBe("");
      } finally { await runner.close(); }
    }
    await expect(ui.submit(args, actor)).resolves.toMatchObject({ deduplicated: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(scripted!.calls).toHaveLength(0);
  });

  it("keeps a pinned API topic on its own model when the default uses a native connection", async () => {
    const { hub, topic, scripted } = await fixture();
    const enqueue = vi.fn();
    const ui = new KuloUiCards({ harness: hub.harness, isAcpMainBrainActive: () => true, onAcpMainBrainCardTurn: enqueue });
    const actor = { conversationId: topic.conversationId };
    const card = await ui.show(makeUiFormCard(), { ...actor, topicId: topic.id, callId: "show-card" });
    await ui.submit({ cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, commandId: "send-form", values: { name: "test" } }, actor);
    await waitForTopicSettled(hub, topic.id);
    expect(scripted!.calls).toHaveLength(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("can still stop a task on a revoked project card without submitting a model turn", async () => {
    const { hub, topic, update, grant, scripted } = await fixture();
    const ticketId = "T-STOP", commandId = "stop-card";
    await seedKuloTicket(hub, grant.deviceId, ticketId, {
      originConversationId: topic.conversationId, originTopicId: topic.id, workerConversationId: 900,
      projectId: grant.id, workspaceDir: grant.workspaceDir, directoryId: grant.directoryId, grantRevision: grant.grantRevision,
      status: "waiting", waiting: { reason: "user", since: 1 },
    });
    const options = [{ id: "stop", label: "Stop", action: "stop" as const }];
    const built = buildTicketDecisionCard({ title: "Waiting", question: "Stop?", options });
    const { confirmation } = await hub.actionConfirmations.ensurePendingCard({
      conversationId: topic.conversationId, topicId: topic.id, ticketId, callId: "ask", kind: "ticket_decision", fingerprint: "test",
      cardInput: built.input, logicalIds: built.logicalIds,
      payload: { kind: "ticket_decision", ticketId, runEpoch: 1, question: "Stop?", options },
    });
    const card = (await hub.uiCards.get(confirmation.cardId!))!;
    const input = { cardId: card.cardId, actionId: card.actions.find((a) => a.label === "Stop")!.id, revision: card.revision, commandId, values: {} };
    await update((ps) => { ps.needsAuthorization.alpha = true; });
    const auth = vi.spyOn(hub.projects, "ensureAuthorized");
    await expect(hub.submitUiAction(input)).resolves.toMatchObject({ status: "cancelled", card: { resultSummary: "已停止任务" } });
    await expect(hub.submitUiAction(input)).resolves.toMatchObject({ deduplicated: true });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[ticketId]?.status).toBe("stopped");
    expect(auth).not.toHaveBeenCalled();
    expect(scripted!.calls).toHaveLength(0);
  });

  it("rechecks the project during final admission after preparing an attachment", async () => {
    const { hub, send, topic, update, att } = await fixture();
    const prep = hub.uploads.buildMultimodalContent.bind(hub.uploads);
    let changed: Promise<void> | undefined;
    vi.spyOn(hub.uploads, "buildMultimodalContent").mockImplementationOnce((...args) => {
      const result = prep(...args);
      changed = update((ps) => { ps.needsAuthorization.alpha = true; });
      return result;
    });
    await expect(send("last-moment")).rejects.toMatchObject({ code: "project_directory_unavailable" });
    await changed;
    expect(await hub.hasSubmittedRequest(topic.id, "last-moment")).toBe(false);
    expect(hub.uploads.getUpload(att.id)?.record.referenceScopes).not.toContain("conversation:" + topic.conversationId);
  });

  it("checks supplied voice project before ASR, including a draft without a topic", async () => {
    const { hub, startHttpServer, id, topic, update, grant } = await fixture();
    const { api } = await startHttpServer();
    const voice = vi.spyOn(hub.voice, "transcribe").mockResolvedValue("voice");
    const authorize = vi.spyOn(hub.projects, "ensureAuthorized").mockResolvedValue(grant);
    const audio = hub.uploads.saveUpload({ name: "test.mp3", bytes: Buffer.from("ID3"), mimeType: "audio/mpeg", ownerId: "local" });
    const body = { assetId: audio.id, projectId: id };
    const path = "/api/voice/transcribe";
    await update((ps) => { ps.needsAuthorization.alpha = true; });
    expect((await api.post(path, body)).status).toBe(409);
    expect((await api.post(path, { ...body, topicId: topic.id })).status).toBe(409);
    expect(authorize).not.toHaveBeenCalled();
    await update((ps) => { delete ps.needsAuthorization.alpha; });
    expect((await api.post(path, { ...body, topicId: topic.id, projectId: "other" })).status).toBe(409);
    const rootRef = hub.uploads.saveUpload({ name: "root.mp3", bytes: Buffer.from("ID3root"), mimeType: "audio/mpeg", ownerId: "remote" });
    hub.uploads.bindAttachments([rootRef], "conversation:" + hub.rootConversation.id, "remote");
    expect((await api.post(path, { ...body, assetId: rootRef.id })).status).toBe(403);
    expect(voice).not.toHaveBeenCalled();
    expect((await api.post(path, body)).status).toBe(200);
    expect(voice).toHaveBeenCalledTimes(1);
    expect(hub.uploads.getUpload(audio.id)?.record.referenceScopes).toEqual([]);
    await update((ps) => { ps.needsAuthorization.alpha = true; });
    expect((await api.post(path, body)).status).toBe(409);
  });

  it("blocks project uploads and voice before storage or recognition while leaving ordinary drafts alone", async () => {
    const { hub, startHttpServer, id, topic, update } = await fixture();
    const { api } = await startHttpServer();
    const asset = hub.uploads.saveUpload({ name: "test.mp3", bytes: Buffer.from("ID3"), mimeType: "audio/mpeg", ownerId: "local" });
    const binary = Buffer.from("private data");
    const upload = (query: string) => api.request("POST", "/api/uploads?name=test.txt" + query, { binary });
    expect((await upload("&projectId=" + id + "&topicId=" + topic.id)).status).toBe(201);
    await update((ps) => { ps.projects.alpha!.dataPolicy = "device_only"; });
    const stream = vi.spyOn(hub.uploads, "saveUploadStream"), save = vi.spyOn(hub.uploads, "saveUpload");
    const asr = vi.spyOn(hub.voice, "transcribe"), calls = vi.spyOn(hub.voiceCalls, "create");
    for (const query of ["&projectId=" + id, "&topicId=" + topic.id, "&dataPolicy=device_only", "&data_policy=device_only"]) {
      expect(await upload(query)).toMatchObject({ status: 409, data: { code: "project_data_policy_unsupported" } });
    }
    for (const dupQuery of ["&dataPolicy=public&dataPolicy=private", "&data_policy=public&data_policy=private", "&dataPolicy=public&data_policy=private"]) {
      expect(await upload(dupQuery)).toMatchObject({ status: 400, data: { error: "重复的附件目标" } });
    }
    expect(await api.post("/api/uploads", { dataPolicy: "public", data_policy: "private", dataBase64: binary.toString("base64") }))
      .toMatchObject({ status: 400, data: { error: "重复的附件目标" } });
    expect(await api.post("/api/uploads?dataPolicy=public", { data_policy: "private", dataBase64: binary.toString("base64") }))
      .toMatchObject({ status: 400, data: { error: "重复的附件目标" } });
    expect((await api.post("/api/uploads", { projectId: id, dataBase64: binary.toString("base64") })).status).toBe(409);
    expect((await api.post("/api/voice/transcribe", { assetId: asset.id, projectId: id })).status).toBe(409);
    expect((await api.post("/api/voice/calls", { topicId: "root", projectId: id, clientId: "web", commandId: "start" })).status).toBe(409);
    expect(stream).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(asr).not.toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
    expect((await upload("")).status).toBe(201);
  });

  it("denies old attachment links, voice and forwards even for the owner with an additional ordinary scope", async () => {
    const { hub, topic, update, startHttpServer } = await fixture();
    const { api } = await startHttpServer();
    const asset = hub.uploads.saveUpload({ name: "test.mp3", bytes: Buffer.from("ID3"), mimeType: "audio/mpeg", ownerId: "local" });
    hub.uploads.bindAttachments([asset], "conversation:" + topic.conversationId, "local");
    hub.uploads.bindAttachments([asset], "conversation:" + hub.rootConversation.id, "local");
    const path = "/api/uploads/" + asset.id;
    expect((await api.get(path)).status).toBe(200);
    await update((ps) => { ps.projects.alpha!.dataPolicy = "device_only"; });
    // A legacy record normally triggers media inspection and a metadata rewrite on first access.
    const index = join(hub.uploads.dir, asset.id + ".meta.json");
    const legacy = JSON.parse(fs.readFileSync(index, "utf8"));
    delete legacy.version;
    fs.writeFileSync(index, JSON.stringify(legacy));
    const asr = vi.spyOn(hub.voice, "transcribe"), bytes = vi.spyOn(hub.uploads, "readUploadBytes");
    for (const suffix of ["", "/meta", "?variant=thumb", "/preview", "/view"]) {
      expect((await api.get(path + suffix)).status).toBe(403);
    }
    expect((await api.request("HEAD", path)).status).toBe(403);
    expect((await api.post("/api/voice/transcribe", { assetId: asset.id, topicId: "root" })).status).toBe(403);
    await expect(sendAndWait(hub, "share", { topicId: "root", requestId: "copy", principalId: "local", attachments: [asset] }))
      .rejects.toMatchObject({ code: "attachment_forbidden" });
    await expect(hub.settingsAssistant.send("share", {
      module: "workers", appearance: "light", clientId: "settings", hasUnsavedChanges: false,
    }, "copy-settings", [asset], "local")).rejects.toMatchObject({ code: "attachment_forbidden" });
    expect(bytes).not.toHaveBeenCalled();
    expect(asr).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(index, "utf8"))).not.toHaveProperty("version");
  });

  it("cannot replay the upload id to recover metadata of a now restricted file", async () => {
    const { hub, topic, update, startHttpServer } = await fixture();
    const { api } = await startHttpServer();
    const upload = () => api.request<{ attachment: { id: string } }>("POST", "/api/uploads?name=private.txt", {
      binary: Buffer.from("private"), headers: { "x-upload-id": "repeat" },
    });
    const { data: { attachment } } = await upload();
    expect((await upload()).data.attachment.id).toBe(attachment.id);
    hub.uploads.bindAttachments([attachment], "conversation:" + topic.conversationId, "local");
    await update((ps) => { ps.projects.alpha!.dataPolicy = "device_only"; });
    const response = await upload();
    expect(response.status).toBe(403);
    expect(response.text).not.toContain("private.txt");
  });

  it("retains the project source of an unsent draft without granting a conversation access", async () => {
    const { hub, topic, update, startHttpServer } = await fixture();
    const { api } = await startHttpServer();
    type Saved = { attachment: { id: string; url: string } };
    const binary = await api.request<Saved>("POST", "/api/uploads?name=first.txt&topicId=" + topic.id, { binary: Buffer.from("first") });
    const json = await api.post<Saved>("/api/uploads", { name: "second.txt", projectId: "alpha", dataBase64: Buffer.from("second").toString("base64") });
    for (const { data: { attachment } } of [binary, json]) {
      expect(attachment).not.toHaveProperty("sourceProjectId");
      expect(hub.uploads.getUpload(attachment.id)?.record.referenceScopes).toEqual([]);
      expect((await api.get(attachment.url)).status).toBe(200);
    }
    await update((ps) => { ps.projects.alpha!.dataPolicy = "device_only"; });
    for (const { data: { attachment } } of [binary, json]) expect((await api.get(attachment.url)).status).toBe(403);
  });

  it("blocks restricted assets for both agent tool paths and media inputs even if the ordinary chat once received them", async () => {
    const { hub, topic, update, att, grant } = await fixture();
    const cid = Number(hub.rootConversation.id);
    hub.uploads.bindAttachments([att], "conversation:" + topic.conversationId, "local");
    hub.uploads.bindAttachments([att], "conversation:" + cid, "local");
    const inspect = createAssetPublisher({
      cards: () => hub.uiCards, uploads: hub.uploads, projects: () => hub.projects, envManager: hub.envManager,
      chatDevice: async () => { throw new Error("asset_id must not open a file path"); }, protectedPaths: () => [], redact: (s) => s,
    });
    const api = { conversationId: cid, callId: "inspect", snapshot: hub.harness.snapshot.bind(hub.harness) } as unknown as ToolExecutionApi;
    const input = { assetId: att.id, path: "asset:" + att.id };
    const present = (action: string) => hub._rt.capAssembly!.capabilityKernel.present(
      { scope: "main", conversationId: cid }, { action, asset_id: att.id },
    );
    await expect(inspect.inspectAsset(input, api, BG)).resolves.toBeDefined();
    await expect(present("inspect_asset")).resolves.toBeDefined();
    const src = await hub.mediaSource(cid);
    await hub._rt.mediaDelivery.validateMediaInput(att.id, src);
    await update((ps) => { ps.projects.alpha!.dataPolicy = "device_only"; });
    const bytes = vi.spyOn(hub.uploads, "readUploadBytes"), bind = vi.spyOn(hub.uploads, "bindAttachments");
    await expect(present("inspect_asset")).rejects.toMatchObject({ code: "capability_forbidden" });
    await expect(present("publish_asset")).rejects.toMatchObject({ code: "capability_forbidden" });
    await expect(inspect.inspectAsset(input, api, BG)).rejects.toMatchObject({ status: 403 });
    await expect(inspect(input, api, BG)).rejects.toMatchObject({ status: 403 });
    await expect(hub._rt.mediaDelivery.validateMediaInput(att.id, src)).rejects.toThrow();
    await expect(hub.mediaSource(topic.conversationId)).rejects.toMatchObject({ code: "project_data_policy_unsupported" });
    expect(bytes).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

  it("never saves a transcript returned under an obsolete grant", async () => {
    const { hub, topic, update, grant } = await fixture();
    vi.spyOn(hub.projects, "ensureAuthorized").mockResolvedValue(grant);
    const asset = hub.uploads.saveUpload({ name: "turn.mp3", bytes: Buffer.from("ID3"), mimeType: "audio/mpeg", ownerId: "local" });
    const asr = vi.spyOn(hub.voice, "transcribe").mockImplementation(async () => {
      await update((ps) => { ps.projects.alpha!.grantRevision++; });
      return "stale";
    });
    await expect(hub.transcribeVoiceAsset(asset.id, { topicId: topic.id, principalId: "local" }))
      .rejects.toMatchObject({ code: "project_binding_changed" });
    expect(asr).toHaveBeenCalledTimes(1);
    expect(hub.uploads.getUpload(asset.id)?.record.transcript).toBeUndefined();
  });

  it("drops stale task reports when resuming a paused chat", async () => {
    const { hub, topic, send } = await fixture();
    const requestId = "kulo:relay:T-404:1";
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.pausedChats = { [String(topic.conversationId)]: [{
        type: "input", requestId, content: "stale", whenBusy: "followUp",
        entry: { kind: WorkerRelayEntry.kind, data: { ticketId: "T-404" } },
      }] };
    }, BG);
    await send("resume");
    expect(await hub.harness.commit((tx) => tx.submissionByRequest(topic.conversationId as ConversationId, requestId), BG)).toBeUndefined();
  });
});
