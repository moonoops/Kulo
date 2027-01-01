import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { HubToClientMessage, TicketRecord } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { prepareWorkerCollaborationContext } from "../packages/hub/src/core/hub-confirmations.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { startExternalWorkerRun } from "../packages/hub/src/scheduler-external-settle.js";
import { workerRelayKey, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { buildRecentWorkSnapshot } from "../packages/hub/src/task-boards.js";
import { bindTicketUpload, validateReviewTargetTicket } from "../packages/hub/src/ticket-dispatch.js";
import {
  assertTicketOperationInTx, assertTicketStopAuthorityInTx, canReadTicketUpload, ticketReviewScope,
} from "../packages/hub/src/ticket-review.js";
import { admitTicketStopInTx } from "../packages/hub/src/ticket-stop.js";
import { parseDueTimestamp } from "../packages/hub/src/tools-router.js";
import { reviewSourceKey } from "../packages/hub/src/ticket-review-source.js";
import { canUseUploadSource } from "../packages/hub/src/upload-access.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";

const id = "T-0001";
const marker = "PRIVATE-WORKER-OUTPUT";
const clean = (v: unknown) => expect(JSON.stringify(v)).not.toContain(marker);
type Detail = Extract<HubToClientMessage, { type: "hub.ticket_detail" }>;
afterEach(() => vi.restoreAllMocks());

async function fixture(delivery: "withheld" | "submitted" | "pending" = "withheld") {
  const { hub, localEnvRoot, startHttpServer } = await createHubFixture({ enableLocalEnv: false });
  const topic = await hub.createTopic("source");
  const file = hub.uploads.saveUpload({ name: marker + ".txt", bytes: Buffer.from(marker), ownerId: "agent:1234" });
  const change = (fn: (t: TicketRecord, tx: Tx) => Promise<void> | void) =>
    hub.harness.commit(async (tx) => { await fn((await tx.doc(KuloStateDoc)).tickets[id]!, tx); }, BG);
  await hub.harness.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc), projects = await tx.doc(KuloProjectsDoc), now = Date.now();
    projects.projects.demo = {
      id: "demo", deviceId: "env", directoryId: "dir", name: "Private", notes: "", workspaceDir: localEnvRoot,
      revision: 1, grantRevision: 1, createdAt: now, updatedAt: now,
    };
    st.topics![topic.id]!.projectId = "demo";
    const t: TicketRecord = {
      id, title: marker, commandId: "original", userSummary: marker, role: "reader", scope: marker, goal: marker,
      contextSummary: marker, projectId: "demo", projectRevision: 1, directoryId: "dir", grantRevision: 1,
      envId: "env", workspaceDir: localEnvRoot, createdAt: now, updatedAt: now, runEpoch: 2,
      originTopicId: topic.id, originConversationId: topic.conversationId, originProjectId: "demo", workerConversationId: 1234,
      latestReport: { state: "ready", summary: marker, deliverable: marker, at: now, attachments: [file] },
      status: "ready", externalExecution: { binding: { kind: "codex", envId: "env" }, runId: "run-id", sessionId: marker },
      relayOwnerKey: await workerRelayOwnerKey(tx, topic.conversationId),
    };
    t.finalRelay = { runEpoch: t.runEpoch, taskId: 501, state: delivery, key: workerRelayKey(t) };
    st.tickets[id] = t;
    bindTicketUpload(hub.uploads, file, t, "agent:1234");
  }, BG);
  const card = () => hub.getCurrentTicketBoard().tickets.find((c) => c.id === id)!;
  const inspect = (key?: string) => hub.inspectTicketDetail(id, BG, key);
  const key = () => {
    const r = card().resultReview;
    if (!r || !("key" in r)) throw new Error("Missing review key");
    return r.key;
  };
  return { hub, startHttpServer, change, card, inspect, key, file, topic };
}

it("does not give an execution-only device a personal result or its attachments, even after the owner reviewed them", async () => {
  const f = await fixture();
  const { server, api } = await f.startHttpServer();
  const token = randomUUID(), node = "execution-only", key = f.key();
  const devices = DeviceInterconnectionManager.prototype;
  vi.spyOn(devices, "authenticateClient").mockImplementation(v => v === token ? node : undefined);
  vi.spyOn(devices, "isActivePairedPrincipal").mockImplementation(v => v === node);
  vi.spyOn(devices, "isSshPrincipal").mockImplementation(v => v === node);
  const ws = await connectHubWs(server.clientWsUrl, token);
  clean(await ws.waitType("hub.snapshot"));
  const after = ws.mark();
  ws.send({ type: "ticket.inspect", ticketId: id, reviewKey: key, requestId: "ssh-review" });
  const answer = await ws.waitForJson(m => m.type === "hub.ticket_detail" || m.type === "hub.error", { after, timeoutMs: 2500 });
  expect(answer.type).toBe("hub.error");
  clean(answer);
  expect(f.card().resultReview?.state).toBe("unread");
  expect((await f.inspect(key)).ticket.latestReport?.summary).toBe(marker);
  const path = "/api/uploads/" + f.file.id;
  expect((await api.get(path, { token })).status).toBe(403);
  expect((await api.get("/api/tickets/" + id + "/deliverables", { token })).status).toBe(403);
  const session = await api.post("/api/media/session", {}, { token });
  expect(session.status).toBe(200);
  const cookie = session.headers.get("set-cookie")?.split(";")[0];
  expect(Boolean(cookie)).toBe(true);
  expect((await api.get(path, { token: null, headers: { cookie: cookie! } })).status).toBe(403);
  expect((await api.get(path)).status).toBe(200);
});

it("only a user opening the current receipt can read an archived result, without resubmitting it", async () => {
  const f = await fixture();
  await f.change(async (_, tx) => { (await tx.doc(KuloStateDoc)).topics![f.topic.id]!.archived = true; });
  const { server, api } = await f.startHttpServer();
  const ws = await connectHubWs(server.clientWsUrl);
  const snapshot = await ws.waitType("hub.snapshot");
  const card = snapshot.tickets.find((t) => t.id === id)!;
  expect(card.resultReview?.state).toBe("unread");
  clean(card);
  clean(snapshot.messages);
  const inspect = async (reviewKey?: string) => {
    const after = ws.mark();
    ws.send({ type: "ticket.inspect", ticketId: id, reviewKey });
    return ws.waitForJson<Detail>((m) => m.type === "hub.ticket_detail", { after, timeoutMs: 2500 });
  };
  clean(await inspect());
  clean(await inspect("wrong"));
  const firstKey = f.key();
  expect(f.card().resultReview?.state).toBe("unread");
  const asset = "/api/uploads/" + f.file.id;
  expect((await api.get(asset)).status).toBe(403);
  expect((await api.get("/api/tickets/" + id + "/deliverables")).status).toBe(403);
  const result = await inspect(firstKey);
  expect(result.resultReview).toEqual({ state: "read", key: firstKey });
  expect(result.ticket.latestReport?.summary).toBe(marker);
  expect(result.ticket.externalExecution).toBeUndefined();
  expect(result.transcript).toEqual([]);
  expect(f.card().resultReview?.state).toBe("read");
  clean(f.card());
  clean(await f.inspect());
  expect((await f.inspect(firstKey)).ticket.latestReport?.summary).toBe(marker);
  expect((await api.get(asset)).status).toBe(200);
  expect((await api.get("/api/tickets/" + id + "/deliverables")).status).toBe(200);
  const before = ws.mark();
  await f.change(async (_, tx) => { (await tx.doc(KuloProjectsDoc)).projects.demo!.grantRevision++; });
  const message = await ws.waitForJson((m) => m.type === "hub.tickets" && m.tickets.some((c) => c.resultReview?.state === "unavailable"), { after: before, timeoutMs: 2500 });
  clean(message);
  clean(await inspect(firstKey));
  expect((await api.get(asset)).status).toBe(403);
  expect((await api.get(asset + "/meta")).status).toBe(403);
  expect((await api.get("/api/tickets/" + id + "/deliverables")).status).toBe(403);
  clean((await f.hub.getTopicView("root")).messages);
  expect((await f.hub.harness.snapshot(KuloStateDoc, BG))?.tickets[id]?.finalRelay?.state).toBe("withheld");
});

it.each(["stopped", "deleted", "unmapped", "missing project", "revoked", "strict", "run", "epoch", "new progress", "report", "rebound", "detached"] as const)(
  "returns safe status for %s through existing links, ignores operation replay and blocks model inspection", async (condition) => {
    const f = await fixture();
    const key = f.key();
    await f.change(async (t, tx) => {
      const st = await tx.doc(KuloStateDoc), p = await tx.doc(KuloProjectsDoc);
      if (condition === "stopped") t.status = "stopped";
      if (condition === "deleted") st.topics![f.topic.id]!.deletedAt = Date.now();
      if (condition === "unmapped") delete st.conversationToTopic![String(f.topic.conversationId)];
      if (condition === "missing project") delete p.projects.demo;
      if (condition === "revoked") p.needsAuthorization.demo = true;
      if (condition === "strict") p.projects.demo!.dataPolicy = "device_only";
      if (condition === "run") t.externalExecution!.runId = "other";
      if (condition === "epoch") t.runEpoch++;
      if (condition === "new progress") { t.runEpoch++; t.latestReport!.state = "progress"; }
      if (condition === "report") t.latestReport!.summary += "changed";
      if (condition === "rebound") st.topics![f.topic.id]!.projectId = "another";
      if (condition === "detached") st.topics![f.topic.id]!.projectId = null;
    });
    const before = vi.spyOn(f.hub.envManager, "requestExternalAgent");
    const state = condition === "stopped" ? "stopped" : "unavailable";
    expect(f.card().resultReview).toEqual({ state });
    clean(f.card());
    expect((await f.inspect(key)).resultReview).toEqual({ state });
    clean(await f.inspect(key));
    clean(await f.inspect());
    await expect(f.hub.inspectWorker(id)).rejects.toThrow();
    await expect(f.hub.listTicketDeliverables(id)).rejects.toMatchObject({ status: 403 });
    await expect(f.hub.readTicketDeliverable(id, "legacy")).rejects.toMatchObject({ status: 403 });
    const code = condition === "stopped" ? "ticket_stopped" : "ticket_scope_denied";
    await expect(f.hub.retryTicket(id)).rejects.toMatchObject({ code });
    await expect(f.hub.steerTicket({ ticketId: id, commandId: "old", text: "continue" })).rejects.toMatchObject({ code });
    expect(before).not.toHaveBeenCalled();
  },
);

it("does not make a personal review available to a new bot, task review pack or recent work prompt", async () => {
  const f = await fixture();
  await f.inspect(f.key());
  const st = await f.hub.harness.snapshot(KuloStateDoc, BG), projects = await f.hub.harness.snapshot(KuloProjectsDoc, BG);
  clean(buildRecentWorkSnapshot({ state: st, projects, conversationId: f.topic.conversationId }));
  expect(() => validateReviewTargetTicket(st, projects, undefined, f.topic.conversationId, id)).toThrow();
  await expect(f.hub.inspectWorker(id)).rejects.toThrow();
  await expect(f.hub.steerTicket({ ticketId: id, commandId: "old", text: "continue" })).rejects.toThrow();
  await expect(f.hub.retryTicket(id)).rejects.toThrow();
});

it("does not let an inspection of an earlier result acknowledge or reveal a new result", async () => {
  const f = await fixture();
  const key = f.key();
  await f.inspect(key);
  await f.change((t) => {
    t.runEpoch++;
    t.finalRelay = { state: "withheld", taskId: 502, runEpoch: t.runEpoch, key: workerRelayKey(t) };
  });
  clean(await f.inspect(key));
  expect(f.card().resultReview).toEqual({ state: "unread", key: f.key() });
  expect(f.key()).not.toBe(key);
  await f.change((t) => { t.finalRelay!.state = "submitted"; });
  clean(await f.inspect(key));
  expect((await f.inspect()).ticket.latestReport?.summary).toBe(marker);
});

it("keeps valid submissions readable, blocks other dispatchers and removes access on project-only change", async () => {
  const f = await fixture("submitted");
  const other = await f.hub.createTopic("other");
  expect(f.card().latestReport?.summary).toBe(marker);
  expect((await f.inspect()).ticket.latestReport?.summary).toBe(marker);
  await expect(f.hub.inspectWorker(id, BG, other.conversationId)).rejects.toThrow();
  expect((await f.hub.inspectWorker(id, BG, f.topic.conversationId)).latestReport?.summary).toBe(marker);
  await f.change(async (_, tx) => { (await tx.doc(KuloProjectsDoc)).projects.demo!.revision++; });
  expect((await f.inspect()).ticket.latestReport?.summary).toBe(marker);
  await f.change(async (_, tx) => { (await tx.doc(KuloProjectsDoc)).projects.demo!.grantRevision++; });
  clean(f.card());
  clean(await f.inspect());
  await expect(f.hub.inspectWorker(id)).rejects.toThrow();
});

it("does not leak a pending report while waiting for final relay claim", async () => {
  const f = await fixture("pending");
  clean(f.card());
  clean(await f.inspect());
  await expect(f.hub.inspectWorker(id)).rejects.toThrow();
  expect(f.card().resultDelivery).toBe("pending");
});

it("accepts a replacement timer for a recurring result but never a replacement worker", async () => {
  const f = await fixture("submitted");
  await f.change((t) => {
    t.schedule = { executeAt: 1, repeatEverySeconds: 3600, nextRunAt: 3_600_001 };
    t.activeTaskId = 502;
    t.status = "waiting";
    t.waiting = { reason: "time", detail: "timer", since: 1, until: 3_600_001 };
  });
  expect((await f.inspect()).ticket.latestReport?.summary).toBe(marker);
  await f.change((t) => { t.status = "running"; delete t.waiting; });
  expect(f.card().resultReview?.state).toBe("unavailable");
  clean(await f.inspect());
});

it("revalidates a native inspection after the project grant changes in flight", async () => {
  const f = await fixture("submitted");
  vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockReturnValue({ online: true } as never);
  vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async () => {
    await f.change(async (_, tx) => { (await tx.doc(KuloProjectsDoc)).projects.demo!.grantRevision++; });
    return { type: "run", run: { id: "run-id", taskId: id, kind: "codex", runEpoch: 2, text: marker, events: [] } } as never;
  });
  const result = await f.inspect();
  expect(result.resultReview?.state).toBe("unavailable");
  clean(result);
});

it("prevents an old attachment id from reaching a second agent through dispatch, steer or materialization", async () => {
  const f = await fixture();
  const t: TicketRecord = {
    id: "T-0002", commandId: "worker", status: "running", role: "reader", envId: "env",
    originTopicId: "root", originConversationId: Number(f.hub.rootConversation.id),
    scratchDir: "/test/scratch", workspaceDir: "/test", workerConversationId: 1235,
    runEpoch: 1, createdAt: 1, updatedAt: 1, title: "test", goal: "test", scope: "*",
  };
  await f.change(async (_, tx) => { (await tx.doc(KuloStateDoc)).tickets[t.id] = t; });
  await f.inspect(f.key());
  for (const action of ["inspect_asset", "publish_asset"] as const) {
    await expect(f.hub._rt.capAssembly!.capabilityKernel.present(
      { scope: "main", conversationId: f.topic.conversationId }, { action, asset_id: f.file.id },
    )).rejects.toMatchObject({ code: "capability_forbidden" });
  }
  await expect(f.hub.dispatchTicket({
    commandId: "copy", title: "copy", goal: "copy", scope: "*", memberId: "kulo", attachmentIds: [f.file.id],
  })).rejects.toMatchObject({ code: "attachment_forbidden" });
  await expect(f.hub.steerTicket({
    commandId: "continue", ticketId: t.id, text: "copy", attachments: [f.file],
  })).rejects.toMatchObject({ code: "attachment_forbidden" });
  vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockReturnValue({ online: true } as never);
  const createDir = vi.fn();
  vi.spyOn(f.hub.envManager, "createExecutionEnv").mockReturnValue({ createDir } as never);
  await expect(f.hub._rt.externalRuntime.materializeAttachments(t, [f.file.id], BG)).rejects.toMatchObject({ code: "attachment_forbidden" });
  expect(createDir).not.toHaveBeenCalled();
});

it("accepts a relabelled root archive only while it keeps the original conversation and receipt", async () => {
  const f = await fixture();
  await f.change(async (t, tx) => {
    const st = await tx.doc(KuloStateDoc), root = st.topics!.root!, archive = st.topics![f.topic.id]!;
    const oldCid = root.conversationId;
    t.originProjectId = null;
    t.originTopicId = "root";
    t.originConversationId = oldCid;
    t.relayOwnerKey = await workerRelayOwnerKey(tx, oldCid);
    t.finalRelay!.key = workerRelayKey(t);
    t.originTopicId = archive.id;
    root.conversationId = archive.conversationId;
    Object.assign(archive, { archived: true, archivedFromRoot: true, projectId: null, conversationId: oldCid });
    st.conversationToTopic![String(oldCid)] = archive.id;
    st.conversationToTopic![String(root.conversationId)] = "root";
  });
  const key = f.key();
  expect((await f.inspect(key)).ticket.latestReport?.summary).toBe(marker);
  await f.change(async (_, tx) => { delete (await tx.doc(KuloStateDoc)).topics![f.topic.id]!.archivedFromRoot; });
  clean(await f.inspect(key));
  expect(f.card().resultReview?.state).toBe("unavailable");
});

async function reviewing() {
  const f = await fixture("submitted");
  await f.change(async (t, tx) => {
    (await tx.doc(KuloStateDoc)).tickets.reviewer = {
      id: "reviewer", title: "review", commandId: "review", role: "reader", goal: "review", scope: "*", readOnly: true,
      envId: t.envId, workspaceDir: t.workspaceDir, scratchDir: "/test/scratch", workerConversationId: 1235,
      projectId: t.projectId, projectRevision: t.projectRevision, directoryId: t.directoryId, grantRevision: t.grantRevision,
      originTopicId: t.originTopicId, originConversationId: t.originConversationId, originProjectId: t.projectId,
      externalExecution: { binding: { kind: "codex", envId: t.envId }, workspaceMode: "read_only" },
      status: "running", createdAt: 1, updatedAt: 1, runEpoch: 1, reviewTicketId: t.id, reviewSourceKey: reviewSourceKey(t),
    };
  });
  const reviewer = (await f.hub.harness.snapshot(KuloStateDoc, BG))!.tickets.reviewer!;
  return { ...f, reviewer };
}

it("stops a review if the upstream report changes while preparing the scratch directory", async () => {
  const f = await reviewing();
  const absolutePath = vi.fn();
  const createDir = vi.fn(async () => {
    await f.change((t) => {
      t.runEpoch++;
      t.finalRelay!.runEpoch = t.runEpoch;
      t.finalRelay!.key = workerRelayKey(t);
    });
    return { ok: true };
  });
  vi.spyOn(f.hub.envManager, "createExecutionEnv").mockReturnValue({ createDir, absolutePath } as never);
  await expect(prepareWorkerCollaborationContext(f.hub, f.reviewer, BG)).rejects.toMatchObject({ code: "review_scope_denied" });
  expect(createDir).toHaveBeenCalledOnce();
  expect(absolutePath).not.toHaveBeenCalled();
});

it.each(["expired", "revoked", "unavailable"])("does not launch a reviewer when its source is %s", async (reason) => {
  const f = await reviewing();
  const h = f.hub.harness;
  const requestExternalAgent = vi.fn();
  const deps = {
    envManager: { getEnvDescriptor: () => ({ capabilities: [], rootDir: "/" }), requestExternalAgent },
    prepareWorkerCollaborationContext: async () => {
      if (reason === "unavailable") throw new Error("review pack unavailable");
      await f.change((t) => {
        if (reason === "expired") t.goal = "changed after review was dispatched";
        else t.finalRelay!.state = "withheld";
      });
      return { reviewContext: marker };
    },
  };
  await startExternalWorkerRun(deps as never, f.reviewer, {
    ticketId: f.reviewer.id, runEpoch: f.reviewer.runEpoch, promptOverride: null,
  }, { now: Date.now, snapshot: h.snapshot.bind(h), commit: h.commit.bind(h) } as never, BG);
  expect(requestExternalAgent).not.toHaveBeenCalled();
  const current = (await h.snapshot(KuloStateDoc, BG))!.tickets.reviewer!;
  expect(current.latestReport?.state).toBe("blocked");
  clean(current.latestReport);
});

it("never accepts old internal review uploads in the ordinary materialization path", async () => {
  const f = await reviewing();
  const ownerId = "agent:" + f.reviewer.workerConversationId;
  const old = f.hub.uploads.saveUpload({ name: "review-summary.md", bytes: Buffer.from(marker), ownerId, internalOnly: true });
  f.hub.uploads.bindAttachments([old], "ticket:reviewer", ownerId);
  vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockReturnValue({ online: true } as never);
  const createDir = vi.fn();
  vi.spyOn(f.hub.envManager, "createExecutionEnv").mockReturnValue({ createDir } as never);
  await expect(f.hub._rt.externalRuntime.materializeAttachments(f.reviewer, [old.id], BG)).rejects.toMatchObject({ code: "attachment_forbidden" });
  expect(createDir).not.toHaveBeenCalled();
});

it("only lets a live worker recover its own staged media before publishing a report", async () => {
  const f = await fixture("submitted");
  const record = f.hub.uploads.getUpload(f.file.id)!.record;
  await f.change(async (t, tx) => {
    t.status = "running";
    delete t.finalRelay;
    delete t.latestReport;
    const st = await tx.doc(KuloStateDoc);
    st.workerArtifacts = { [id]: [f.file] };
    const access = await ticketReviewScope(tx);
    expect(canUseUploadSource(access, record, false, t.id)).toBeUndefined();
    expect(canUseUploadSource(access, record, false, "other")).toBe(false);
    expect(canUseUploadSource(access, record, false)).toBe(false);
    expect(canUseUploadSource(access, record, true)).toBe(false);
    expect(canUseUploadSource(access, { ...record, ownerId: "agent:2000" }, false, t.id)).toBe(false);
    (await tx.doc(KuloProjectsDoc)).projects.demo!.grantRevision++;
    expect(canUseUploadSource(access, record, false, t.id)).toBe(false);
  });
});

it("rejects Object.prototype keys in assertTicketOperationInTx, assertTicketStopAuthorityInTx and canReadTicketUpload", async () => {
  const { hub } = await createHubFixture({ enableLocalEnv: false });
  await hub.harness.commit(async (tx) => {
    const scope = await ticketReviewScope(tx);
    for (const protoKey of ["T-missing", "toString", "constructor", "valueOf", "__proto__"]) {
      await expect(assertTicketOperationInTx(tx, protoKey)).rejects.toMatchObject({ status: 404, code: "ticket_not_found" });
      await expect(assertTicketStopAuthorityInTx(tx, protoKey, 1)).rejects.toMatchObject({ status: 404, code: "ticket_not_found" });
      await expect(admitTicketStopInTx(tx, { ticketId: protoKey, reason: "test" })).rejects.toMatchObject({ status: 404, code: "ticket_not_found" });
      expect(canReadTicketUpload(scope, { id: "u1", referenceScopes: [`ticket:${protoKey}`] })).toBeUndefined();
      expect(canReadTicketUpload(scope, { id: "u1", referenceScopes: [`ticket:${protoKey}`], ownerId: "agent:1" })).toBe(false);
    }
    expect("runEpoch" in Object.prototype.toString).toBe(false);
    expect("status" in Object.prototype.toString).toBe(false);
  }, BG);
  for (const protoKey of ["T-missing", "toString", "constructor", "valueOf", "__proto__"]) {
    await expect(hub.inspectTicketDetail(protoKey)).rejects.toThrow(`Ticket '${protoKey}' not found`);
    await expect(hub.inspectWorker(protoKey)).rejects.toThrow(`Ticket '${protoKey}' not found`);
    await expect(hub.listTicketDeliverables(protoKey)).rejects.toMatchObject({ status: 404, code: "ticket_not_found" });
    await expect(hub.readTicketDeliverable(protoKey, "f1")).rejects.toMatchObject({ status: 404, code: "ticket_not_found" });
  }
  expect(parseDueTimestamp("2026-03-01T10:00:00Z", undefined, undefined, 1_700_000_000_000)).toBe(Date.parse("2026-03-01T10:00:00Z"));
  expect(parseDueTimestamp("2024-02-29T10:00:00Z", undefined, undefined, 1_700_000_000_000)).toBe(Date.parse("2024-02-29T10:00:00Z"));
  for (const impossible of ["2026-02-29T10:00:00Z", "2026-02-31T10:00:00Z", "2026-04-31T08:00:00+08:00"]) {
    expect(parseDueTimestamp(impossible, undefined, undefined, 1_700_000_000_000)).toBeUndefined();
  }
});

it("allows active Kulo fallback relay asset access for an archived topic and immediately revokes it on grant change", async () => {
  const f = await fixture("submitted");
  const rootCid = Number(f.hub.rootConversation.id);
  await f.change(async (t, tx) => {
    (await tx.doc(KuloStateDoc)).topics![f.topic.id]!.archived = true;
    t.finalRelay!.fallbackConversationId = rootCid;
  });
  expect(f.card().resultReview).toBeUndefined();
  const { api } = await f.startHttpServer();
  const asset = "/api/uploads/" + f.file.id;
  expect((await api.get(asset)).status).toBe(200);
  await expect(f.hub._rt.capAssembly!.capabilityKernel.present(
    { scope: "main", conversationId: rootCid }, { action: "inspect_asset", asset_id: f.file.id },
  )).resolves.toBeDefined();
  await f.change(async (_, tx) => { (await tx.doc(KuloProjectsDoc)).projects.demo!.grantRevision++; });
  expect(f.card().resultReview?.state).toBe("unavailable");
  expect((await api.get(asset)).status).toBe(403);
  await expect(f.hub._rt.capAssembly!.capabilityKernel.present(
    { scope: "main", conversationId: rootCid }, { action: "inspect_asset", asset_id: f.file.id },
  )).rejects.toMatchObject({ code: "capability_forbidden" });
});

it("lets the user archive/close or discard staged changes on archived or revoked tickets while still blocking model calls", async () => {
  // 1) Archived topic with reviewed resultReview card (user clicking 归档)
  const archived = await fixture("submitted");
  await archived.change(async (_, tx) => { (await tx.doc(KuloStateDoc)).topics![archived.topic.id]!.archived = true; });
  expect(archived.card().resultReview?.state).toBe("read");
  await expect(archived.hub.closeTicket({
    ticketId: id, commandId: "model-close", kind: "obsolete", reason: "model", originConversationId: archived.topic.conversationId,
  })).rejects.toMatchObject({ code: "ticket_scope_denied" });
  const closedArchived = await archived.hub.closeTicket({
    ticketId: id, commandId: "user-archive", kind: "obsolete", reason: "用户归档",
  });
  expect(closedArchived.status).toBe("closed");
  clean(closedArchived);

  // 2) Revoked directory grant with staged changes: user can discard & release write lock, model cannot
  const revoked = await fixture("submitted");
  vi.spyOn(revoked.hub._rt.stagedApply, "discardTicketStagedWorkspace").mockResolvedValue(false);
  await revoked.change(async (t, tx) => {
    delete t.externalExecution;
    t.workspaceStaging = {
      mode: "staged", stagedCwd: "/tmp/staged-copy",
      stagedDiff: { hasChanges: true, added: ["a.txt"], modified: [], deleted: [], conflictFiles: [] },
    };
    const st = await tx.doc(KuloStateDoc);
    st.slots.writeHolders = [id];
    (await tx.doc(KuloProjectsDoc)).projects.demo!.grantRevision++;
  });
  expect(revoked.card().resultReview?.state).toBe("unavailable");
  await expect(revoked.hub._rt.stagedApply.discardStagedChanges({
    ticketId: id, commandId: "model-discard", originConversationId: revoked.topic.conversationId,
  })).rejects.toMatchObject({ code: "ticket_scope_denied" });
  await expect(revoked.hub._rt.stagedApply.discardStagedChanges({
    ticketId: id, commandId: "user-discard",
  })).resolves.toEqual({ discarded: true });
  const closedRevoked = await revoked.hub.closeTicket({
    ticketId: id, commandId: "user-close-revoked", kind: "obsolete", reason: "用户忽略",
  });
  expect(closedRevoked.status).toBe("closed");
  clean(closedRevoked);
  expect((await revoked.hub.harness.snapshot(KuloStateDoc, BG))?.slots.writeHolders).toEqual([]);
});
