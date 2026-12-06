import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { LiveDoc, UserEntry, type Conversation, type ConversationId, type EntryRecord } from "@earendil-works/pi-durable";
import { applyTicketBoardDelta, type ClientToHubMessage, type HubToClientMessage, type TicketRecord } from "@kulo/protocol";
import { startKuloHubServer, type KuloHub } from "@kulo/hub";
import { ChatAttachmentGrantsDoc, PendingChatAttachmentsDoc } from "../packages/hub/src/chat-attachment-deliveries.js";
import { submitAutomaticChatInput } from "../packages/hub/src/chat-control.js";
import { queuedChatEntries } from "../packages/hub/src/chat-submissions.js";
import * as deliveryReceipts from "../packages/hub/src/delivery-receipts.js";
import { DeliveryReceiptDoc, assertValidReplyReference, clientDeliveryIntent, type ReliableClientMessage } from "../packages/hub/src/delivery-receipts.js";
import { resolveResponseContext } from "../packages/hub/src/response-context.js";
import { SearchEvidenceHistory, loadSearchEvidencePrefix } from "../packages/hub/src/search-history.js";
import { CoordinatorEventEntry, KuloStateDoc, WorkerRecoveryEntry, WorkerRelayEntry, recordProcessedCommand } from "../packages/hub/src/state.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { HUB_TEST_ADMIN_TOKEN, withHubTestAuth } from "./helpers/hub-auth.js";
import { createHubFixture, isOrchestratorContext, toolTurn, type ScriptedFn } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const j = path.join;
const chat = (requestId: string, content = "第一条"): Extract<ReliableClientMessage, { type: "chat.send" }> => ({
  type: "chat.send", topicId: "root", requestId, content, whenBusy: "steer",
});
const gate = () => {
  const r = Promise.withResolvers<void>();
  return { promise: r.promise, release: r.resolve };
};
const tk = async (hub: KuloHub, id: string) => (await hub.inspectTicketDetail(id)).ticket;
const rootView = (hub: KuloHub) => hub.getTopicView("root");
const deliv = (hub: KuloHub, msg: ReliableClientMessage, who?: string) => hub.deliverClientMessage(msg, who);
const commit = <T>(hub: KuloHub, fn: Parameters<KuloHub["harness"]["commit"]>[0]): Promise<T> => hub.harness.commit(fn as never, ctx);
const snap = (hub: KuloHub, doc: any, key?: any) => (key === undefined ? hub.harness.snapshot(doc, ctx) : hub.harness.snapshot(doc, key, ctx));
const upGet = (fx: DelFx, id: string) => fx.api!.get(`/api/uploads/${id}`);
const saveUp = (hub: KuloHub, name: string, body = name, ownerId = "sender", mimeType?: string) =>
  hub.uploads.saveUpload({ name, bytes: Buffer.from(body), ownerId, ...(mimeType ? { mimeType } : {}) });
const scopesOf = (hub: KuloHub, id: string) => hub.uploads.getUpload(id)?.record.referenceScopes;
const expectConflict = (hub: KuloHub, msg: ReliableClientMessage, who?: string) =>
  expect(deliv(hub, msg, who)).rejects.toMatchObject({ code: "request_intent_conflict" });
const expectForbidden = (hub: KuloHub, msg: ReliableClientMessage, who?: string) =>
  expect(deliv(hub, msg, who)).rejects.toMatchObject({ code: "attachment_forbidden", status: 403 });
const expectDedup = (hub: KuloHub, msg: ReliableClientMessage, extra: Record<string, unknown> = {}, who?: string) =>
  expect(deliv(hub, msg, who)).resolves.toMatchObject({ deduplicated: true, ...extra });

async function waitGate(promise: Promise<void>, signal?: AbortSignal) {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      signal?.removeEventListener("abort", done);
      resolve();
    };
    signal?.addEventListener("abort", done, { once: true });
    void promise.then(done);
  });
}

const heldOrch: ScriptedFn = async (req, call) => {
  if (isOrchestratorContext(req)) {
    await new Promise<void>((res) => {
      if (call.options?.signal?.aborted) return res();
      call.options?.signal?.addEventListener("abort", () => res(), { once: true });
    });
  }
  const ab = Boolean(call.options?.signal?.aborted);
  return fauxAssistantMessage(ab ? "" : "收到", { stopReason: ab ? "aborted" : "stop" });
};

async function openHub(opts: {
  stateDir?: string; enableLocalEnv?: boolean; respond?: ScriptedFn; orchestrator?: ScriptedFn; worker?: ScriptedFn;
} = {}) {
  const dir = opts.stateDir ?? useTempDir("kulo-del-");
  return createHubFixture({
    http: true, enableLocalEnv: opts.enableLocalEnv ?? true,
    scripted: {
      modelId: "delivery-model", models: [{ id: "delivery-model", input: ["text", "image"] }],
      ...(opts.respond ? { respond: opts.respond } : {}),
      ...(opts.orchestrator ? { orchestrator: opts.orchestrator } : !opts.respond ? { orchestrator: () => "收到" } : {}),
      ...(opts.worker ? { worker: opts.worker } : {}),
    },
    config: {
      stateDir: dir, identityDir: j(dir, "identity"), localEnvRoot: j(dir, "workspace"), workerEnvIds: [],
      model: { defaultProvider: "openai", defaultModel: "delivery-model", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
    },
  });
}
type DelFx = Awaited<ReturnType<typeof openHub>>;

async function openCli(fx: DelFx, query = "", awaitSnap = true) {
  const ws = await connectWsClient<HubToClientMessage, ClientToHubMessage>(`${fx.server!.clientWsUrl}${query}`, { token: HUB_TEST_ADMIN_TOKEN });
  const wait = <T extends HubToClientMessage["type"]>(
    type: T, match: (m: Extract<HubToClientMessage, { type: T }>) => boolean = () => true, after = 0,
  ) => waitFor(() => ws.messages.slice(after).find((m): m is Extract<HubToClientMessage, { type: T }> => m.type === type && match(m as never)), 6_000);
  const ack = (id: string) => wait("hub.ack", (m) => m.requestId === id);
  const err = (id: string) => wait("hub.error", (m) => m.requestId === id);
  const cAck = (id: string, dup?: boolean) => wait("hub.ack", (m) => m.commandId === id && (dup === undefined || m.deduplicated === dup));
  const cErr = (id: string) => wait("hub.error", (m) => m.commandId === id);
  if (awaitSnap) await wait("hub.snapshot");
  return { ...ws, wait, ack, err, cAck, cErr };
}

const flushWs = (ws: WebSocket) => new Promise<void>((r) => {
  ws.once("pong", () => r());
  ws.ping();
});

function probeOrigin(url: string, origin: string) {
  return new Promise<void>((res, rej) => {
    const ws = new WebSocket(withHubTestAuth(url), { headers: { Origin: origin } });
    ws.once("open", () => {
      ws.close();
      res();
    });
    ws.once("unexpected-response", (_q, r) => {
      ws.terminate();
      rej(new Error(`HTTP ${r.statusCode}`));
    });
    ws.once("error", rej);
  });
}

function failCommit() {
  const write = deliveryReceipts.writeDeliveryReceipt;
  return vi.spyOn(deliveryReceipts, "writeDeliveryReceipt").mockImplementation(async (...args) => {
    await write(...args);
    if (args[1]?.action === "chat.send" && args[3] === "complete") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
}

function pauseSnap(hub: KuloHub, orig: KuloHub["getFullClientSnapshot"]) {
  const [entered, resume] = [gate(), gate()];
  vi.spyOn(hub, "getFullClientSnapshot").mockImplementationOnce(async (...args) => {
    const s = await orig(...args);
    entered.release();
    await resume.promise;
    return s;
  });
  return { entered, resume };
}

async function schedTicket(fx: DelFx, id = "sched-1", repeatEverySeconds?: number) {
  const t = await fx.hub.dispatchTicket({
    commandId: id, title: id, goal: "g", scope: fx.stateDir, role: "coder",
    executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...(repeatEverySeconds === undefined ? {} : { repeatEverySeconds }),
  });
  await waitFor(async () => (await tk(fx.hub, t.id)).waiting?.reason === "time");
  return t;
}

const retireCache = (hub: KuloHub) =>
  commit(hub, async (tx) => {
    const s = await tx.doc(KuloStateDoc);
    for (let i = 0; i < 300; i++) recordProcessedCommand(s, `cache-${i}`, "unused", "test");
  });

describe("Delivery Receipts, Attachment Grants & Recovery", () => {
  it.each(["before", "after"] as const)("recovers killed Hub %s SQLite commit without uncommitted grants", async (boundary) => {
    const fx = await openHub();
    const atts = ["first.txt", "second.txt"].map((n) => saveUp(fx.hub, n));
    const reqId = `crash-${boundary}`;
    const secondFile = fx.hub.uploads.getUpload(atts[1]!.id)!.filePath;
    const scope = `conversation:${fx.hub.rootConversation.id}`;
    await fx.close();

    const paths = Object.fromEntries(["protocol", "env", "recovery"].map((n) => [`@kulo/${n}`, [fileURLToPath(new URL(`../packages/${n}/src/index.ts`, import.meta.url))]]));
    fs.writeFileSync(j(fx.stateDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths } }));
    const child = spawnSync(
      process.execPath,
      [
        "--import", createRequire(import.meta.url).resolve("tsx"),
        fileURLToPath(new URL("./helpers/crash-chat-attachment-commit.ts", import.meta.url)),
        fx.stateDir, boundary, reqId, ...atts.map((a) => a.id),
      ],
      { cwd: fx.stateDir, env: { PATH: process.env.PATH, TMPDIR: os.tmpdir() }, encoding: "utf8", timeout: 15_000 },
    );
    expect([child.error, child.signal], child.stderr).toEqual([undefined, "SIGKILL"]);

    if (boundary === "before") fs.renameSync(secondFile, `${secondFile}.offline`);
    const rest = await openHub({ stateDir: fx.stateDir });
    if (boundary === "before") {
      expect(await rest.hub.hasSubmittedRequest("root", reqId)).toBe(false);
      expect((await upGet(rest, atts[0]!.id)).status).toBe(403);
      expect(rest.hub.uploads.canReadUpload(atts[0]!.id, "agent:test", (s) => s === scope)).toBe(false);
      fs.renameSync(`${secondFile}.offline`, secondFile);
    } else {
      expect(await rest.hub.hasSubmittedRequest("root", reqId)).toBe(true);
      for (const a of atts) expect((await upGet(rest, a.id)).status).toBe(200);
    }
    const msg = { ...chat(reqId, "crash test"), attachments: atts };
    const first = await deliv(rest.hub, msg, "sender");
    await expectDedup(rest.hub, msg, { submissionId: first.submissionId }, "sender");
    for (const a of atts) {
      expect([(await upGet(rest, a.id)).text, rest.hub.uploads.canReadUpload(a.id, "agent:test", (s) => s === scope)]).toEqual([a.name, true]);
    }
    await waitFor(async () => (await rootView(rest.hub)).messages.filter((r) => r.requestId === reqId).length === 1);
  }, 25_000);

  it.each(["retry", "restart"] as const)("publishes interrupted chat attachments cleanly on %s", async (recovery) => {
    const fx = await openHub();
    const owner = "device-a";
    const assets = ["one.txt", "two.txt"].map((n) => saveUp(fx.hub, n, n, owner));
    const msg = { ...chat("int-att"), attachments: assets };
    const intent = clientDeliveryIntent(msg, owner)!;
    const scope = `conversation:${fx.hub.rootConversation.id}`;
    const fault = failCommit();
    await expect(deliv(fx.hub, msg, owner)).rejects.toThrow("disk full");
    expect([await fx.hub.hasSubmittedRequest("root", intent.id), (await snap(fx.hub, DeliveryReceiptDoc, intent.key))?.phase]).toEqual([false, "admitted"]);
    for (const a of assets) {
      expect([scopesOf(fx.hub, a.id), (await upGet(fx, a.id)).status, fx.hub.uploads.canReadUpload(a.id, "agent:test", (s) => s === scope)]).toEqual([[], 403, false]);
    }
    await expectConflict(fx.hub, msg, "another");
    await expectConflict(fx.hub, { ...msg, attachments: [assets[0]!] }, owner);
    fault.mockRestore();

    let rest = fx;
    if (recovery === "restart") {
      await fx.close();
      rest = await openHub({ stateDir: fx.stateDir });
    } else {
      await deliv(rest.hub, msg, owner);
    }
    expect([await rest.hub.hasSubmittedRequest("root", intent.id), (await snap(rest.hub, PendingChatAttachmentsDoc))?.messages]).toEqual([true, {}]);
    for (const a of assets) expect([scopesOf(rest.hub, a.id), (await upGet(rest, a.id)).text]).toEqual([[scope], a.name]);
    const [p1, p2] = await Promise.all([deliv(rest.hub, msg, owner), deliv(rest.hub, msg, owner)]);
    expect(p1).toMatchObject({ deduplicated: true, submissionId: p2.submissionId });
    await waitFor(async () => (await rootView(rest.hub)).messages.some((i) => i.role === "user" && i.requestId === intent.id));
  });

  it("enforces transfer revocation, admission ordering, replay/history repair, scopes, and excerpts", async () => {
    expect(() => assertValidReplyReference({ messageId: 1, role: "assistant", text: "p", excerpt: true })).not.toThrow();
    expect(() => assertValidReplyReference({ messageId: 1, role: "assistant", text: "f" })).not.toThrow();
    expect(() => assertValidReplyReference({ messageId: 1, role: "assistant", text: "x", excerpt: "yes" })).toThrow();

    const fx = await openHub();
    const topic = await fx.hub.createTopic("S");
    const [src, sec, exist] = [saveUp(fx.hub, "source.txt", "source", "src-owner"), saveUp(fx.hub, "second.txt", "second"), saveUp(fx.hub, "existing.txt", "already shared")];
    const rootScope = `conversation:${fx.hub.rootConversation.id}`;
    fx.hub.uploads.bindAttachments([src], `conversation:${topic.conversationId}`, "src-owner");
    fx.hub.uploads.bindAttachments([exist], rootScope, "sender");

    const blkMsg = { ...chat("int-src"), attachments: [src, exist, sec] };
    const fault = failCommit();
    await expect(deliv(fx.hub, blkMsg, "sender")).rejects.toThrow("disk full");
    fault.mockRestore();
    expect(scopesOf(fx.hub, src.id)).not.toContain(rootScope);
    expect((await upGet(fx, exist.id)).text).toBe("already shared");
    await fx.hub.deleteTopic(topic.id);
    await expectForbidden(fx.hub, blkMsg, "sender");
    expect([scopesOf(fx.hub, sec.id), (await upGet(fx, src.id)).status]).toEqual([[], 403]);
    await expect(deliv(fx.hub, { ...chat("third-tx"), attachments: [src] }, "third")).rejects.toMatchObject({ status: 403 });

    fx.scripted!.setHandlers({
      orchestrator: [
        () => toolTurn("tool_search", { query: "kulo_inspect_asset", limit: 3 }),
        () => fauxAssistantMessage([fauxToolCall("kulo_inspect_asset", { asset_id: src.id }), fauxToolCall("kulo_inspect_asset", { asset_id: exist.id })], { stopReason: "toolUse" }),
        () => "ok",
      ],
    });
    await (await fx.hub.sendUserMessage("check")).wait(ctx);
    const checks = (await fx.hub.rootConversation.context(ctx)).messages.filter((r) => r.role === "toolResult" && r.toolName === "kulo_inspect_asset");
    expect(checks).toHaveLength(2);
    expect(checks).toContainEqual(expect.objectContaining({ isError: true, content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("尚未收到这份附件") })]) }));
    expect(checks).toContainEqual(expect.objectContaining({
      isError: false, content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("already shared") })]),
    }));

    const ordA = ["open.txt", "close.txt"].map((n) => saveUp(fx.hub, n));
    const [ord1, ord2] = [{ ...chat("ord-1"), attachments: ordA }, { ...chat("ord-2"), attachments: [ordA[1]!] }];
    const f2 = failCommit();
    await expect(deliv(fx.hub, ord1, "sender")).rejects.toThrow("disk full");
    await expect(deliv(fx.hub, ord2, "sender")).rejects.toThrow("disk full");
    f2.mockRestore();

    const recvT = await fx.hub.createTopic("R");
    const note = saveUp(fx.hub, "note.txt", "doc", "init-s");
    const { id, name, kind, mimeType, size, url } = note;
    const repMsg = { ...chat("pre-bind"), topicId: recvT.id, attachments: [{ id, name, kind, mimeType, size, url }] };
    const repI = clientDeliveryIntent(repMsg, "init-s")!;
    const repOrig = await deliv(fx.hub, repMsg, "init-s");
    await commit(fx.hub, async (tx) => {
      (await tx.doc(DeliveryReceiptDoc, repI.key, {})).continuation = {};
      delete (await tx.doc(ChatAttachmentGrantsDoc)).byAsset[note.id];
    });
    const noteMeta = j(fx.hub.uploads.dir, `${note.id}.meta.json`);
    const noteRec = fx.hub.uploads.getUpload(note.id)!.record;

    const exA = saveUp(fx.hub, "ex.txt", "hello excerpt", "u1", "text/plain");
    const replyTo = { messageId: 1, role: "assistant" as const, text: "first", excerpt: true };
    const exI = clientDeliveryIntent({ type: "chat.send", topicId: "root", content: "q", attachments: [exA], replyTo, requestId: "req-ex" }, "u1");
    fx.scripted!.setHandlers({ orchestrator: () => "ok" });
    await (await fx.hub.sendUserMessage("q", { topicId: "root", principalId: "u1", requestId: "req-ex", attachments: [exA], replyTo, deliveryIntent: exI })).wait(ctx);

    await fx.close();
    fs.writeFileSync(noteMeta, JSON.stringify({ ...noteRec, referenceScopes: [] }));
    const rest = await openHub({ stateDir: fx.stateDir });
    await expectForbidden(rest.hub, blkMsg, "sender");
    expect([(await snap(rest.hub, PendingChatAttachmentsDoc))?.messages, (await upGet(rest, src.id)).status, (await upGet(rest, exist.id)).text]).toEqual([{}, 403, "already shared"]);
    await waitFor(async () => {
      const ids = (await rootView(rest.hub)).messages.filter((r) => r.role === "user").map((r) => r.requestId);
      return ids.includes(ord1.requestId) && ids.includes(ord2.requestId) && ids.indexOf(ord1.requestId) < ids.indexOf(ord2.requestId);
    });
    expect((await rootView(rest.hub)).messages.find((m) => m.requestId === "req-ex")?.replyTo).toEqual(replyTo);
    expect([rest.hub.uploads.canReadUpload(exA.id, "u1"), rest.hub.uploads.canReadUpload(exA.id, "u2")]).toEqual([true, true]);

    await expectConflict(rest.hub, repMsg, "other");
    await expectConflict(rest.hub, { ...repMsg, topicId: "root" }, "init-s");
    await expectDedup(rest.hub, repMsg, { submissionId: repOrig.submissionId }, "init-s");
    expect(scopesOf(rest.hub, note.id)).toEqual([`conversation:${recvT.conversationId}`]);

    await waitFor(async () => !(await rootView(rest.hub)).live.busy);
    const [hSh, hPr] = [saveUp(rest.hub, "sh.txt", "sent", "h-own"), saveUp(rest.hub, "pr.txt", "priv", "h-own")];
    const hMsg = { ...chat("hist-rep"), attachments: [hSh] };
    const hI = clientDeliveryIntent(hMsg, "h-own")!;
    await deliv(rest.hub, hMsg, "h-own");
    const origSub = await waitFor(async () => {
      const s = await commit<any>(rest.hub, (tx) => tx.submissionByRequest(rest.hub.rootConversation.id, hI.id));
      return s?.type === "input" && s.entry ? s : undefined;
    });
    await commit(rest.hub, async (tx) => {
      await tx.appendEntry(KuloUserEntry, rest.hub.rootConversation.id, { data: { kuloContentVersion: 1, text: hMsg.content, requestId: hI.id, attachments: [hPr] } });
      (await tx.doc(DeliveryReceiptDoc, hI.key, {})).continuation = {};
      delete (await tx.doc(ChatAttachmentGrantsDoc)).byAsset[hSh.id];
    });
    fs.writeFileSync(j(rest.hub.uploads.dir, `${hSh.id}.meta.json`), JSON.stringify({ ...rest.hub.uploads.getUpload(hSh.id)!.record, referenceScopes: [] }));
    const win = await rest.hub.getTopicMessageWindow("root", Number(origSub?.entry));
    expect(win.messages).toContainEqual(expect.objectContaining({ id: Number(origSub?.entry), attachments: [hSh] }));
    expect([scopesOf(rest.hub, hSh.id), scopesOf(rest.hub, hPr.id)]).toEqual([[rootScope], []]);

    const liveT = await rest.hub.createTopic("T");
    const [vis, workOnly, retired] = ["s", "w", "r"].map((n) => saveUp(rest.hub, `${n}.txt`, n, "src-d"));
    rest.hub.uploads.bindAttachments([vis!, retired!], `conversation:${liveT.conversationId}`, "src-d");
    rest.hub.uploads.bindAttachments([workOnly!], "ticket:worker", "src-d");
    await expect(deliv(rest.hub, { ...chat("fwd-vis"), attachments: [vis!] }, "other-d")).resolves.toHaveProperty("submissionId");
    await rest.hub.deleteTopic(liveT.id);
    for (const a of [workOnly!, retired!]) await expectForbidden(rest.hub, { ...chat(`fwd-${a.id}`), attachments: [a] }, "other-d");
  });

  it("enforces ACK-lost recovery, conflicts, principal binding, migration, rollback, WS errors", async () => {
    const held = await openHub({ respond: heldOrch });
    const c1 = await openCli(held);
    const id1 = (await c1.wait("hub.snapshot")).deliveryIdentity;
    c1.send(chat("lost-ack"));
    await c1.close();
    const origSubId = await waitFor(async () => {
      const r = await snap(held.hub, DeliveryReceiptDoc, clientDeliveryIntent(chat("lost-ack"))!.key);
      return typeof r?.ack.submissionId === "number" && r.ack.submissionId > 0 ? r.ack.submissionId : undefined;
    });
    await held.close();
    const r1 = await openHub({ stateDir: held.stateDir });
    const c2 = await openCli(r1);
    expect((await c2.wait("hub.snapshot")).deliveryIdentity).toEqual(id1);
    c2.send(chat("lost-ack"));
    expect(await c2.ack("lost-ack")).toMatchObject({ submissionId: origSubId, deduplicated: true });
    c2.send(chat("second", "第二条"));
    await c2.ack("second");
    await waitFor(async () => (await rootView(r1.hub)).messages.filter((i) => i.role === "user").map((i) => i.requestId).join(",") === "lost-ack,second");
    await r1.close();

    const fx = await openHub();
    const orig = chat("same-id");
    const acc = await deliv(fx.hub, orig);
    await expectDedup(fx.hub, { content: orig.content, requestId: orig.requestId, topicId: "root", type: "chat.send" }, { submissionId: acc.submissionId });
    expect(JSON.stringify(await snap(fx.hub, DeliveryReceiptDoc, clientDeliveryIntent(orig)!.key))).not.toContain(orig.content);
    for (const v of [
      { ...orig, content: "rep" },
      { ...orig, attachments: [{ id: "miss", name: "o.txt", kind: "file" as const, mimeType: "text/plain", size: 2, url: "/api/uploads/miss" }] },
      { ...orig, targetDeviceId: "other" },
      { type: "chat.retry" as const, topicId: "root", requestId: "same-id" },
    ]) await expect(deliv(fx.hub, v)).rejects.toMatchObject({ code: "request_intent_conflict", status: 409 });

    const [p1, p2] = await Promise.all([deliv(fx.hub, chat("co-1")), deliv(fx.hub, chat("co-1"))]);
    expect(p2).toMatchObject({ submissionId: p1.submissionId, deduplicated: true });
    const [okC, badC] = await Promise.allSettled([deliv(fx.hub, chat("col", "a")), deliv(fx.hub, chat("col", "b"))]);
    expect([okC.status, badC]).toEqual(["fulfilled", expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "request_intent_conflict" }) })]);

    const pChat = chat("p-chat", "a");
    await deliv(fx.hub, pChat, "dev-a");
    await expectConflict(fx.hub, pChat, "dev-b");
    const pTick = await schedTicket(fx, "p-task");
    const pSteer: ReliableClientMessage = { type: "ticket.steer", ticketId: pTick.id, commandId: "p-cmd", text: "a" };
    await deliv(fx.hub, pSteer, "dev-a");
    await expectConflict(fx.hub, pSteer, "dev-b");
    await expectConflict(fx.hub, { type: "ticket.stop", ticketId: pTick.id, commandId: "p-cmd" }, "dev-b");

    const legMsg = chat("leg-in", "old");
    const legAcc = await deliv(fx.hub, legMsg);
    await commit(fx.hub, (tx) => tx.retireDoc(DeliveryReceiptDoc, clientDeliveryIntent(legMsg)!.key));
    await expectConflict(fx.hub, { ...legMsg, content: "bad" }, "other");
    await expectConflict(fx.hub, { ...legMsg, targetDeviceId: "other-t" });
    await expectDedup(fx.hub, legMsg, { submissionId: legAcc.submissionId });

    const migMsg = chat("p-mig");
    await deliv(fx.hub, migMsg, "dev-a");
    const migI = clientDeliveryIntent(migMsg, "dev-a")!;
    const migRec = (await snap(fx.hub, DeliveryReceiptDoc, migI.key))!;
    await commit(fx.hub, async (tx) => {
      await tx.retireDoc(DeliveryReceiptDoc, migI.key);
      const old = await tx.doc(DeliveryReceiptDoc, migI.legacyKey, { fingerprint: migI.legacyFingerprint, action: migI.action });
      Object.assign(old, { phase: migRec.phase, ack: { ...migRec.ack }, continuation: { ...migRec.continuation } });
    });
    await expectDedup(fx.hub, migMsg, { submissionId: migRec.ack.submissionId }, "dev-a");
    await expectConflict(fx.hub, migMsg, "dev-b");

    const wrSpy = vi.spyOn(deliveryReceipts, "writeDeliveryReceipt").mockRejectedValueOnce(new Error("interrupted"));
    await expect(deliv(fx.hub, chat("atomic"))).rejects.toThrow("interrupted");
    expect(await commit(fx.hub, (tx) => tx.submissionByRequest(fx.hub.rootConversation.id, "atomic"))).toBeUndefined();
    wrSpy.mockRestore();
    await deliv(fx.hub, chat("atomic"));

    const ws = await openCli(fx);
    ws.send(chat("wire-c"));
    await ws.ack("wire-c");
    ws.send(chat("wire-c", "c"));
    expect(await ws.err("wire-c")).toMatchObject({ code: "request_intent_conflict", status: 409, retryable: false });
    const delSpy = vi.spyOn(fx.hub, "deliverClientMessage");
    for (const [id, err, exp] of [
      ["transient", Object.assign(new Error("unavail"), { status: 503 }), { status: 503, retryable: true }],
      ["sqlite-lock", Object.assign(new Error("locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 }), { status: 503, retryable: true }],
      ["business", new Error("rejected"), { status: 400, retryable: false }],
    ] as const) {
      delSpy.mockRejectedValueOnce(err);
      ws.send(chat(id));
      expect(await ws.err(id)).toMatchObject(exp);
    }
    delSpy.mockRestore();
    ws.send(chat("transient"));
    await ws.ack("transient");
  });

  it("persists ticket, abort/retry, schedule, and deleted-topic receipts across restarts", async () => {
    const fx = await openHub();
    const [tSteer, tOld, tInt, tClose, tSStop, tSDel, tSPart, tSDone] = await Promise.all([
      schedTicket(fx, "ts"), schedTicket(fx, "to"), schedTicket(fx, "ti"), schedTicket(fx, "tc"),
      schedTicket(fx, "ss", 60), schedTicket(fx, "sd", 60), schedTicket(fx, "sp", 60), schedTicket(fx, "sn"),
    ]);
    const steerCmd: ReliableClientMessage = { type: "ticket.steer", commandId: "st-1", ticketId: tSteer.id, text: "a" };
    const retryCmd: ReliableClientMessage = { type: "ticket.retry", commandId: "rt-1", ticketId: tSteer.id };
    for (const m of [steerCmd, retryCmd, { type: "ticket.stop", commandId: "sp-l", ticketId: tSteer.id } as const]) await deliv(fx.hub, m);
    const stoppedBefore = await tk(fx.hub, tSteer.id);

    const oldStop: ReliableClientMessage = { type: "ticket.stop", commandId: "os-1", ticketId: tOld.id, reason: "s" };
    await deliv(fx.hub, oldStop);
    await commit(fx.hub, async (tx) => {
      const n = (await tx.doc(KuloStateDoc)).tickets[tOld.id]!;
      Object.assign(n, { runEpoch: n.runEpoch + 1, status: "ready", latestReport: { state: "ready", summary: "d", at: Date.now() } });
      delete n.stoppedReason;
    });
    const newerEpoch = (await tk(fx.hub, tOld.id)).runEpoch;

    const intStop: ReliableClientMessage = { type: "ticket.stop", commandId: "is-1", ticketId: tInt.id };
    vi.spyOn(fx.hub.mediaJobs, "list").mockRejectedValueOnce(new Error("disc"));
    await expect(deliv(fx.hub, intStop)).rejects.toThrow("disc");
    const intEpoch = (await tk(fx.hub, tInt.id)).runEpoch;

    await commit(fx.hub, async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets[tClose.id]!.status = "ready";
    });
    const closeCmd: ReliableClientMessage = { type: "ticket.close", ticketId: tClose.id, commandId: "cl-1", kind: "obsolete", reason: "ok" };
    await deliv(fx.hub, closeCmd);
    const origClosure = (await tk(fx.hub, tClose.id)).closure;

    const sStopCmd: ReliableClientMessage = { type: "schedule.stop", ticketId: tSStop.id, commandId: "ss-1" };
    const sDelCmd: ReliableClientMessage = { type: "schedule.delete", ticketId: tSDel.id, commandId: "sd-1" };
    const ws = await openCli(fx);
    ws.send(sStopCmd);
    await ws.cAck("ss-1");
    ws.send(sDelCmd);
    await ws.close();
    await waitFor(async () => ((await tk(fx.hub, tSDel.id)).schedule?.deletedAt ?? 0) > 0);
    const sDelAt = (await tk(fx.hub, tSDel.id)).schedule!.deletedAt;

    const sPartCmd: ReliableClientMessage = { type: "schedule.delete", ticketId: tSPart.id, commandId: "sp-1" };
    vi.spyOn(fx.hub.mediaJobs, "list").mockRejectedValueOnce(new Error("int-sched"));
    await expect(deliv(fx.hub, sPartCmd)).rejects.toThrow("int-sched");
    const sPartEp = (await tk(fx.hub, tSPart.id)).runEpoch;

    const doneRep = { state: "ready" as const, summary: "keep", at: Date.now() };
    await commit(fx.hub, async (tx) => {
      const cur = (await tx.doc(KuloStateDoc)).tickets[tSDone.id]!;
      Object.assign(cur, { status: "ready", latestReport: doneRep, waiting: undefined });
      cur.schedule!.nextRunAt = null;
    });
    const sDoneCmd: ReliableClientMessage = { type: "schedule.delete", ticketId: tSDone.id, commandId: "sn-1" };
    await deliv(fx.hub, sDoneCmd);

    await retireCache(fx.hub);
    await fx.close();

    const r = await openHub({ stateDir: fx.stateDir });
    await expectDedup(r.hub, steerCmd, { ticketId: tSteer.id });
    await expectDedup(r.hub, retryCmd, { ticketId: tSteer.id });
    expect(await tk(r.hub, tSteer.id)).toMatchObject({ status: "stopped", runEpoch: stoppedBefore.runEpoch });
    await expectConflict(r.hub, { ...steerCmd, text: "chg" });

    await expectDedup(r.hub, oldStop);
    expect(await tk(r.hub, tOld.id)).toMatchObject({ status: "ready", runEpoch: newerEpoch });
    await deliv(r.hub, intStop);
    expect([(await tk(r.hub, tInt.id)).runEpoch, (await snap(r.hub, DeliveryReceiptDoc, clientDeliveryIntent(intStop)!.key))?.phase]).toEqual([intEpoch, "complete"]);

    await expectDedup(r.hub, closeCmd);
    expect((await tk(r.hub, tClose.id)).closure).toEqual(origClosure);
    await expectConflict(r.hub, { ...closeCmd, reason: "chg" });

    const rWs = await openCli(r);
    rWs.send(sStopCmd);
    expect(await rWs.cAck("ss-1")).toMatchObject({ deduplicated: true, ticketId: tSStop.id });
    rWs.send(sDelCmd);
    expect(await rWs.cAck("sd-1")).toMatchObject({ deduplicated: true, ticketId: tSDel.id });
    expect((await tk(r.hub, tSDel.id)).schedule?.deletedAt).toBe(sDelAt);
    await expectConflict(r.hub, { ...sStopCmd, type: "schedule.delete" });
    await expectDedup(r.hub, sPartCmd);
    expect((await tk(r.hub, tSPart.id)).runEpoch).toBe(sPartEp);
    await expectDedup(r.hub, sDoneCmd);
    expect(await tk(r.hub, tSDone.id)).toMatchObject({ status: "ready", latestReport: doneRep });

    const [removed, valid] = [await r.hub.createTopic("D"), await r.hub.createTopic("V")];
    const cDel = await openCli(r, `?topic=${removed.id}`);
    const ident = (await cDel.wait("hub.snapshot")).deliveryIdentity;
    await r.hub.deleteTopic(removed.id);
    const mark = cDel.messages.length;
    cDel.send({ type: "state.sync", requestId: "sync-del" });
    expect(await cDel.wait("hub.snapshot", () => true, mark)).toMatchObject({ activeTopicId: "root", deliveryIdentity: ident });
    cDel.send({ type: "chat.send", topicId: removed.id, content: "x", requestId: "del-m" });
    expect(await cDel.err("del-m")).toMatchObject({ code: "topic_deleted", status: 404, retryable: false });
    cDel.send({ type: "chat.send", topicId: valid.id, content: "ok", requestId: "ok-m" });
    expect(await cDel.ack("ok-m")).toMatchObject({ topicId: valid.id });

    const cMiss = await openCli(r, "?topic=other-hub-topic");
    expect(await cMiss.wait("hub.snapshot")).toMatchObject({ activeTopicId: "root" });
    cMiss.send({ type: "chat.send", topicId: "other-hub-topic", content: "x", requestId: "miss-m" });
    expect(await cMiss.err("miss-m")).toMatchObject({ code: "topic_not_found", status: 404, retryable: false });

    const snapSpy = vi.spyOn(r.hub, "getFullClientSnapshot").mockRejectedValueOnce(new Error("snap fail"));
    const cErr = await openCli(r, `?topic=${valid.id}`, false);
    expect(await cErr.wait("hub.error")).toMatchObject({ message: "snap fail" });
    expect(snapSpy).toHaveBeenCalledTimes(1);
    cErr.send({ type: "state.sync", requestId: "rec-snap" });
    expect(await cErr.wait("hub.snapshot")).toMatchObject({ activeTopicId: valid.id });
    await r.close();

    const h = await openHub({ respond: heldOrch });
    await deliv(h.hub, chat("first-run"));
    await waitFor(async () => (await rootView(h.hub)).live.busy);
    const qLeg = chat("leg-q", "q");
    await deliv(h.hub, qLeg);
    await commit(h.hub, (tx) => tx.retireDoc(DeliveryReceiptDoc, clientDeliveryIntent(qLeg)!.key));
    await expectConflict(h.hub, { ...qLeg, content: "bad" }, "other");
    await expectDedup(h.hub, qLeg);

    const oldAb: ReliableClientMessage = { type: "chat.abort", topicId: "root", requestId: "old-ab" };
    const abSpy = vi.spyOn(h.hub.harness, "abortTask").mockRejectedValueOnce(new Error("int-ab"));
    await expect(deliv(h.hub, oldAb)).rejects.toThrow("int-ab");
    await deliv(h.hub, { type: "chat.abort", topicId: "root", requestId: "new-ab" });
    const oldRt: ReliableClientMessage = { type: "chat.retry", topicId: "root", requestId: "old-rt" };
    await deliv(h.hub, oldRt);
    await waitFor(async () => (await rootView(h.hub)).live.busy);
    const runTask = (await snap(h.hub, LiveDoc, h.hub.rootConversation.id))?.run?.taskId;
    const before = abSpy.mock.calls.length;
    await deliv(h.hub, oldAb);
    expect([abSpy.mock.calls.length, (await snap(h.hub, LiveDoc, h.hub.rootConversation.id))?.run?.taskId]).toEqual([before, runTask]);

    await deliv(h.hub, { type: "chat.abort", topicId: "root", requestId: "stop-rt" });
    await retireCache(h.hub);
    await h.close();
    const h2 = await openHub({ stateDir: h.stateDir, respond: heldOrch });
    await expectDedup(h2.hub, oldRt);
    expect((await rootView(h2.hub)).live.busy).toBe(false);
    expect((await snap(h2.hub, KuloStateDoc))?.pausedChats?.[String(h2.hub.rootConversation.id)]).toBeDefined();
  });
});

describe("WebSocket Subscriptions, Ticket Deltas, ACK Attribution & HTTP/WS Security", () => {
  it("handles early subscriptions, select/sync races, shared watches, and redacted deltas", async () => {
    const fx = await openHub({ enableLocalEnv: false });
    const starting = gate();
    const origFull = fx.hub.getFullClientSnapshot.bind(fx.hub);
    const reads = vi.spyOn(fx.hub, "getFullClientSnapshot").mockImplementation(async (...args) => {
      const s = await origFull(...args);
      await starting.promise;
      return s;
    });
    const updates = vi.spyOn(fx.hub.settingsAssistant, "updateContext");
    const subCtx = { module: "workers", hasUnsavedChanges: false, appearance: "light", clientId: "early-c" } as const;
    const [aband, conn] = await Promise.all([openCli(fx, "", false), openCli(fx, "", false)]);
    try {
      aband.send({ type: "settings.assistant.subscribe", context: { ...subCtx, clientId: "ab" }, requestId: "ab" });
      conn.send({ type: "settings.assistant.subscribe", context: subCtx, requestId: "early" });
      await Promise.all([flushWs(aband.ws), flushWs(conn.ws)]);
      await aband.close();
    } finally {
      starting.release();
    }
    expect((await conn.wait("hub.snapshot")).supportsPing).toBe(true);
    await conn.wait("hub.settings_assistant", (m) => m.requestId === "early");
    await conn.ack("early");
    expect(updates.mock.calls.map(([v]) => v.clientId)).toEqual(["early-c"]);
    const beforePing = reads.mock.calls.length;
    conn.send({ type: "client.ping", requestId: "hb" });
    await conn.ack("hb");
    expect(reads.mock.calls).toHaveLength(beforePing);
    reads.mockRestore();

    const [a, b] = [await fx.hub.createTopic("A"), await fx.hub.createTopic("B")];
    const c = await openCli(fx);
    const syncP = pauseSnap(fx.hub, origFull);
    const [oldSel, readSel] = [gate(), gate()];
    const origV = fx.hub.getTopicView.bind(fx.hub);
    const viewSpy = vi.spyOn(fx.hub, "getTopicView").mockImplementation(async (...args) => {
      const r = await origV(...args);
      if (args[0] === a.id) {
        readSel.release();
        await oldSel.promise;
      }
      return r;
    });
    try {
      c.send({ type: "state.sync", requestId: "old-s" });
      await syncP.entered.promise;
      c.send({ type: "topic.select", topicId: a.id, selectionVersion: 1, requestId: "sel-a" });
      await readSel.promise;
      c.send({ type: "topic.select", topicId: b.id, selectionVersion: 2, requestId: "sel-b" });
      await c.ack("sel-b");
    } finally {
      oldSel.release();
      syncP.resume.release();
      viewSpy.mockRestore();
    }
    await Promise.all([c.ack("sel-a"), c.ack("old-s")]);
    expect(c.messages.filter((m) => m.type === "hub.snapshot").map((m) => [m.activeTopicId, m.selectionVersion])).toEqual([["root", 0], [b.id, 2]]);
    expect(c.messages.some((m) => m.type === "hub.messages" && m.selectionVersion === 1)).toBe(false);

    const rec = await openCli(fx, `?topic=${encodeURIComponent(b.id)}&selectionVersion=2`);
    expect(await rec.wait("hub.snapshot")).toMatchObject({ activeTopicId: b.id, selectionVersion: 2 });

    const cA = await openCli(fx, `?topic=${a.id}`);
    const p1 = pauseSnap(fx.hub, origFull);
    try {
      cA.send({ type: "state.sync", requestId: "del" });
      await p1.entered.promise;
      await commit(fx.hub, (tx) => tx.appendEntry(UserEntry, a.conversationId as ConversationId, { model: [{ role: "user", content: "mid-snap", timestamp: Date.now() }] }));
      await cA.wait("hub.messages", (m) => m.messages.some((i) => i.text === "mid-snap"));
    } finally {
      p1.resume.release();
    }
    await cA.ack("del");
    expect(cA.messages.filter((m) => m.type === "hub.snapshot").at(-1)).toMatchObject({
      activeTopicId: a.id, messages: expect.arrayContaining([expect.objectContaining({ text: "mid-snap" })]),
    });

    const p2 = pauseSnap(fx.hub, origFull);
    try {
      cA.send({ type: "state.sync", requestId: "b-del" });
      await p2.entered.promise;
      await fx.hub.deleteTopic(a.id);
    } finally {
      p2.resume.release();
    }
    await cA.ack("b-del");
    expect(cA.messages.filter((m) => m.type === "hub.snapshot").at(-1)).toMatchObject({ activeTopicId: "root", messages: [] });

    const rest = await fx.hub.createTopic("Rest");
    await fx.hub.deleteTopic(rest.id);
    await fx.hub.projects.restoreTopic(rest.id);
    const [both, resG] = [gate(), gate()];
    const origCards = fx.hub.uiCards.snapshot.bind(fx.hub.uiCards);
    let readers = 0;
    const cardSpy = vi.spyOn(fx.hub.uiCards, "snapshot").mockImplementation(async (...args) => {
      if (args[0] === rest.conversationId) {
        if (++readers === 2) both.release();
        await resG.promise;
      }
      return origCards(...args);
    });
    const [w1, w2] = await Promise.all([openCli(fx, `?topic=${rest.id}`, false), openCli(fx, `?topic=${rest.id}`, false)]);
    try {
      await both.promise;
    } finally {
      resG.release();
      cardSpy.mockRestore();
    }
    await Promise.all([w1.wait("hub.snapshot"), w2.wait("hub.snapshot")]);
    const pubSpy = vi.fn();
    const unsub = fx.hub.subscribe({
      onTopicView: (id, msgs) => {
        if (id === rest.id && msgs.some((i) => i.text === "one-pub")) pubSpy();
      },
    });
    try {
      await commit(fx.hub, (tx) => tx.appendEntry(UserEntry, rest.conversationId as ConversationId, { model: [{ role: "user", content: "one-pub", timestamp: Date.now() }] }));
      await Promise.all([w1, w2].map((cl) => cl.wait("hub.messages", (m) => m.messages.some((i) => i.text === "one-pub"))));
      expect(pubSpy).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }

    const mkT = (id: string, at: number): TicketRecord => ({
      id, commandId: id, title: id, role: "coder", goal: "t", scope: "t", status: "closed",
      envId: "local", workspaceDir: fx.stateDir, workerConversationId: at, runEpoch: 1, createdAt: at, updatedAt: at,
    });
    await commit(fx.hub, async (tx) => {
      Object.assign((await tx.doc(KuloStateDoc)).tickets, { first: mkT("first", 1), second: mkT("second", 2) });
    });
    const [mod, leg] = await Promise.all([openCli(fx, "?ticketDeltas=1"), openCli(fx)]);
    const snap0 = await mod.wait("hub.snapshot");
    await commit(fx.hub, async (tx) => {
      Object.assign((await tx.doc(KuloStateDoc)).tickets.first!, { title: "ordinary before marked private", updatedAt: 3 });
    });
    const [edit, full] = await Promise.all([
      mod.wait("hub.ticket_delta", (m) => m.upsert.some((t) => t.updatedAt === 3)),
      leg.wait("hub.tickets", (m) => m.tickets[0]?.updatedAt === 3),
    ]);
    const afterEdit = applyTicketBoardDelta(snap0.tickets, edit);
    expect([edit.previousRevision, afterEdit, afterEdit[1]]).toEqual([snap0.ticketRevision, full.tickets, snap0.tickets[0]]);

    const mut = await fx.hub.getBoardSnapshot();
    mut.tickets[0]!.title = "mut";
    mut.slots.max = -1;
    expect(fx.hub.getCurrentTicketBoard()).toMatchObject({ tickets: full.tickets, slots: full.slots });

    fx.hub.connectionManager.rememberSecrets(["marked private"]);
    const red = fx.hub.getCurrentTicketBoard();
    const priv = await mod.wait("hub.ticket_delta", (m) => m.previousRevision === edit.ticketRevision);
    expect(JSON.stringify(priv)).not.toContain("marked private");
    expect(applyTicketBoardDelta(afterEdit, priv)).toEqual(red.tickets);

    await commit(fx.hub, async (tx) => {
      delete (await tx.doc(KuloStateDoc)).tickets.first;
    });
    const rem = await mod.wait("hub.ticket_delta", (m) => m.removed.includes("first"));
    mod.send({ type: "state.sync", requestId: "b-sync" });
    const synced = await mod.wait("hub.snapshot", (m) => m.ticketRevision === rem.ticketRevision);
    expect(applyTicketBoardDelta(red.tickets, rem)).toEqual(synced.tickets);

    const phrase = "priv phrase";
    const origRed = fx.hub.connectionManager.redact.bind(fx.hub.connectionManager);
    vi.spyOn(fx.hub.connectionManager, "redact").mockImplementation((txt) => {
      if (txt === "reg phrase") fx.hub.connectionManager.rememberSecrets([phrase]);
      return origRed(txt);
    });
    await commit(fx.hub, async (tx) => {
      Object.assign((await tx.doc(KuloStateDoc)).tickets, { echo: { ...mkT("echo", 4), title: phrase }, register: { ...mkT("register", 5), title: "reg phrase" } });
    });
    const [comb, legC] = await Promise.all([
      mod.wait("hub.ticket_delta", (m) => m.upsert.some((t) => t.id === "register")),
      leg.wait("hub.tickets", (m) => m.tickets.some((t) => t.id === "register")),
    ]);
    expect(JSON.stringify(comb)).not.toContain(phrase);
    expect(applyTicketBoardDelta(synced.tickets, comb)).toEqual(legC.tickets);
    expect([mod.messages.some((m) => m.type === "hub.tickets"), leg.messages.some((m) => m.type === "hub.ticket_delta")]).toEqual([false, false]);
  });

  it("attributes WS errors, deduplicates steer/close, handles human-stopped close, HTTP/WS security", async () => {
    let wCalls = 0;
    const fx = await openHub({
      orchestrator: () => "ok",
      worker: () => (++wCalls === 1 ? toolTurn("kulo_report", { state: "blocked", summary: "p", question: "8080/9090?" }) : toolTurn("kulo_report", { state: "ready", summary: "8080" })),
    });
    const topicA = await fx.hub.createTopic("A");
    const c = await openCli(fx);

    c.send({
      type: "chat.send", topicId: topicA.id, content: "b", requestId: "bad-a",
      attachments: [{ id: "att_m", name: "m.png", mimeType: "image/png", size: 10, kind: "image", url: "/api/uploads/att_m" }],
    });
    expect(await c.err("bad-a")).toMatchObject({ action: "chat.send", topicId: topicA.id });
    c.send({ type: "ticket.inspect", ticketId: "T-9999", requestId: "miss-t" });
    const inspErr = await c.err("miss-t");
    expect(inspErr).toMatchObject({ action: "ticket.inspect", ticketId: "T-9999" });
    expect(inspErr.message).toContain("T-9999");

    const t = await fx.hub.dispatchTicket({ commandId: "dp", title: "P", goal: "g", scope: fx.localEnvRoot, role: "coder" });
    await c.wait("hub.tickets", (m) => m.tickets.some((x) => x.id === t.id && x.status === "waiting" && x.waiting?.reason === "coordinator"));
    const pausedEp = (await tk(fx.hub, t.id)).runEpoch;

    c.send({ type: "ticket.steer", ticketId: t.id, text: "8080", commandId: "st-1" });
    expect(await c.cAck("st-1")).toMatchObject({ action: "ticket.steer", ticketId: t.id });
    await c.wait("hub.tickets", (m) => m.tickets.some((x) => x.id === t.id && x.status === "ready"));
    const readyEp = (await tk(fx.hub, t.id)).runEpoch;
    expect(readyEp).toBe(pausedEp + 1);

    c.send({ type: "ticket.steer", ticketId: t.id, text: "8080", commandId: "st-1" });
    await c.cAck("st-1", true);
    expect([(await tk(fx.hub, t.id)).runEpoch, wCalls]).toEqual([readyEp, 2]);

    c.send({ type: "ticket.close", ticketId: t.id, kind: "obsolete", reason: "ok", commandId: "cl-1" });
    await c.cAck("cl-1");
    c.send({ type: "ticket.close", ticketId: t.id, kind: "obsolete", reason: "ok", commandId: "cl-1" });
    await c.cAck("cl-1", true);

    c.send({ type: "ticket.steer", ticketId: t.id, text: "late", commandId: "after-cl" });
    expect(await c.cErr("after-cl")).toMatchObject({ code: "ticket_stopped", action: "ticket.steer" });
    expect(await fx.hub.hasProcessedCommand("after-cl")).toBe(false);

    const t2 = await fx.hub.dispatchTicket({ commandId: "ds", title: "S", goal: "g", scope: fx.localEnvRoot, role: "coder" });
    await fx.hub.stopTicket(t2.id, "manual");
    await expect(
      fx.hub.closeTicket({ ticketId: t2.id, commandId: "ai-cl", originConversationId: 1, kind: "obsolete", reason: "AI" }),
    ).rejects.toThrow("human-stopped; cannot overwrite as closed.");
    c.send({ type: "ticket.close", ticketId: t2.id, kind: "obsolete", reason: "r1", commandId: "ui-cl-1" });
    await c.cAck("ui-cl-1");
    expect(await tk(fx.hub, t2.id)).toMatchObject({ status: "closed", stoppedReason: "manual", closure: { reason: "r1" } });
    c.send({ type: "ticket.close", ticketId: t2.id, kind: "obsolete", reason: "r2", commandId: "ui-cl-2" });
    await c.cAck("ui-cl-2");
    expect((await tk(fx.hub, t2.id)).closure?.reason).toBe("r1");

    const [emptyWeb, popWeb] = [useTempDir("kulo-ew-"), useTempDir("kulo-pw-")];
    fs.writeFileSync(j(popWeb, "index.html"), '<!doctype html><div id="root"></div>');
    fs.writeFileSync(j(popWeb, "favicon-32.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const missSrv = await startKuloHubServer(fx.hub, { port: 0, webDistDir: emptyWeb });
    try {
      const res = await fetch(`${missSrv.url}/`);
      expect([res.status, res.headers.get("referrer-policy"), res.headers.get("x-content-type-options")]).toEqual([503, "no-referrer", "nosniff"]);
      expect(await res.text()).not.toContain("<script>");
    } finally {
      await missSrv.close();
    }
    const popSrv = await startKuloHubServer(fx.hub, { port: 0, webDistDir: popWeb });
    try {
      const r0 = await fetch(`${popSrv.url}/`);
      expect([r0.status, r0.headers.get("referrer-policy"), r0.headers.get("x-content-type-options")]).toEqual([200, "no-referrer", "nosniff"]);
      const fav = await fetch(`${popSrv.url}/favicon.ico`);
      expect([fav.status, fav.headers.get("content-type")]).toEqual([200, "image/png"]);
      await expect(probeOrigin(popSrv.clientWsUrl, "https://evil.example")).rejects.toThrow("HTTP 401");
      await probeOrigin(popSrv.clientWsUrl, popSrv.url);
    } finally {
      await popSrv.close();
    }
  });
});

describe("Durable Chat Interjections & Response Ownership", () => {
  it("projects busy receipts, steers at tool bounds, preserves paused, keeps workers alive", async () => {
    const proj = queuedChatEntries({
      conversation: { id: 1 },
      docs: {
        "pi.live": {},
        "pi.inbox": {
          items: [
            {
              id: 1, mode: "steer", content: "private-prompt",
              entry: { kind: "kulo.user", data: { kuloContentVersion: 1, text: "visible", attachments: [], requestId: "one", createdAt: 123 } },
            },
            { id: 2, mode: "steer", content: "internal" },
            { id: 3, mode: "steer", content: "voice-private", entry: { kind: "kulo.voice.delegation", data: {} } },
            { id: 4, mode: "write", entry: { kind: "kulo.user", data: { kuloContentVersion: 1, text: "write", attachments: [] } } },
          ],
        },
      },
    } as never);
    expect([proj.entries.length, proj.deliveries.get(-1)]).toEqual([1, { delivery: "paused", submissionId: 1 }]);
    expect(JSON.stringify(proj.entries)).not.toContain("private");

    const [g1, entered] = [gate(), gate()];
    let calls = 0;
    const seen: TranscriptContext[] = [];
    const fx = await openHub({
      enableLocalEnv: false,
      respond: async (req, call) => {
        if (!isOrchestratorContext(req)) return "T";
        seen.push(req);
        if (++calls === 1) {
          entered.release();
          await waitGate(g1.promise, call.options?.signal);
          return toolTurn("kulo_expression", { face: "thinking", cue: "w" });
        }
        return `ans-${calls}`;
      },
    });
    const hidden = "synthetic-queued-secret-93851";
    fx.hub.connectionManager.rememberSecrets([hidden]);
    const [own, other] = [saveUp(fx.hub, "own.txt", "own", "local", "text/plain"), saveUp(fx.hub, "other.txt", "priv", "other-c", "text/plain")];

    await fx.hub.sendUserMessage("first", { requestId: "first" });
    await entered.promise;
    const c = await openCli(fx);
    c.send({ type: "chat.send", topicId: "root", content: "second", requestId: "second" });
    c.send({ type: "chat.send", topicId: "root", content: "third", requestId: "third" });
    const [ack2, ack3] = await Promise.all([c.ack("second"), c.ack("third")]);
    expect(ack2).toMatchObject({ delivery: "queued", submissionId: expect.any(Number) });
    expect(ack3.submissionId).toBeGreaterThan(ack2.submissionId!);

    await expect(fx.hub.sendUserMessage("forb", { requestId: "forb", attachments: [other], principalId: "local" })).rejects.toMatchObject({ code: "attachment_forbidden" });
    await fx.hub.sendUserMessage(`safe ${hidden}`, { requestId: "att-own", attachments: [own], principalId: "local" });
    await fx.hub.rootConversation.submit({
      type: "input", content: "model-only", whenBusy: "steer", requestId: "att-forged",
      entry: { kind: "kulo.user", data: { kuloContentVersion: 1, text: "forged", attachments: [other], requestId: "att-forged", createdAt: Date.now() } as never },
    }, ctx);

    const viewQ = await rootView(fx.hub);
    const rec2 = viewQ.messages.find((m) => m.requestId === "second")!;
    expect(rec2).toMatchObject({ id: -ack2.submissionId!, submissionId: ack2.submissionId, delivery: "queued" });
    expect(viewQ.messages.find((m) => m.requestId === "att-own")?.attachments).toEqual([expect.objectContaining({ id: own.id })]);
    expect(viewQ.messages.find((m) => m.requestId === "att-forged")?.parts).toContainEqual(expect.objectContaining({ type: "markdown", text: "附件不可用" }));
    expect(JSON.stringify(viewQ.messages)).not.toContain(hidden);

    await c.close();
    const c2 = await openCli(fx);
    expect((await c2.wait("hub.snapshot")).messages.filter((m) => m.delivery === "queued").map((m) => m.requestId)).toContain("second");
    c2.send({ type: "chat.send", topicId: "root", content: "second", requestId: "second" });
    expect(await c2.ack("second")).toMatchObject({ deduplicated: true, submissionId: ack2.submissionId, delivery: "queued" });

    g1.release();
    await waitFor(async () => !(await rootView(fx.hub)).live.busy, 7_000);
    expect(JSON.stringify(seen[1]?.messages)).toContain("second");
    const finalU = (await rootView(fx.hub)).messages.filter((m) => m.role === "user");
    expect([finalU.every((m) => m.id > 0 && m.delivery === undefined), finalU.find((m) => m.requestId === "second")?.createdAt]).toEqual([true, rec2.createdAt]);
    await fx.close();

    const [hold, hit] = [gate(), gate()];
    let stopCalls = 0;
    const fx2 = await openHub({
      enableLocalEnv: false,
      respond: async (req, call) => {
        if (!isOrchestratorContext(req)) return "T";
        stopCalls += 1;
        hit.release();
        await waitGate(hold.promise, call.options?.signal);
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    });
    await fx2.hub.sendUserMessage("start", { requestId: "start" });
    await hit.promise;
    const [prep, admit, ded, chk] = [gate(), gate(), gate(), gate()];
    const origProc = fx2.hub.connectionManager.processText.bind(fx2.hub.connectionManager);
    vi.spyOn(fx2.hub.connectionManager, "processText").mockImplementation(async (t, o) => {
      if (t === "keep-this") {
        prep.release();
        await admit.promise;
      }
      return origProc(t, o);
    });
    const cs = await openCli(fx2);
    vi.spyOn(fx2.hub, "hasSubmittedRequest").mockImplementationOnce(async () => {
      chk.release();
      await ded.promise;
      return false;
    });
    cs.send({ type: "chat.send", topicId: "root", content: "keep-this", requestId: "kept" });
    await Promise.all([prep.promise, chk.promise]);
    cs.send({ type: "chat.abort", topicId: "root", requestId: "stop-kept" });
    admit.release();
    await cs.ack("stop-kept");
    ded.release();
    const keptAck = await cs.ack("kept");
    await waitFor(async () => (await rootView(fx2.hub)).messages.find((m) => m.requestId === "kept")?.delivery === "paused");
    expect(stopCalls).toBe(1);

    const mkAuto = (content: string, requestId: string, kind: string, data: Record<string, unknown>) =>
      ({ type: "input" as const, content, requestId, whenBusy: "followUp" as const, entry: { kind, data } });
    const autoDrafts = [
      mkAuto("def-res", "a-res", WorkerRelayEntry.kind, { ticketId: "T-1", title: "r", role: "coder", state: "ready", summary: "ok", deliverable: null, question: null }),
      mkAuto("def-blk", "a-blk", WorkerRelayEntry.kind, { ticketId: "T-2", title: "b", role: "coder", state: "blocked", summary: "q", deliverable: null, question: "q" }),
      mkAuto("def-prm", "a-prm", CoordinatorEventEntry.kind, { eventKind: "host_action_request", requestId: "cfm-1", ticketId: "T-3", createdAt: Date.now() }),
      mkAuto("def-rec", "a-rec", WorkerRecoveryEntry.kind, { ticketId: "T-4", rootTicketId: "T-4", startedAt: Date.now(), attempt: 1, runEpoch: 1 }),
    ];
    for (const d of [...autoDrafts, autoDrafts[0]!]) {
      await commit(fx2.hub, (tx) => submitAutomaticChatInput(tx, fx2.hub.rootConversation, d as never));
    }
    expect((await snap(fx2.hub, KuloStateDoc))?.pausedChats?.[String(fx2.hub.rootConversation.id)]).toHaveLength(4);
    await fx2.close();

    const rCtxs: TranscriptContext[] = [];
    const fx2R = await openHub({
      stateDir: fx2.stateDir, enableLocalEnv: false,
      respond: (req) => {
        rCtxs.push(req);
        return "resumed";
      },
    });
    expect((await rootView(fx2R.hub)).messages.find((m) => m.requestId === "kept")).toMatchObject({ delivery: "paused", submissionId: keptAck.submissionId });
    expect(await fx2R.hub.retryTurn("root", "res-k")).toEqual({ retried: true });
    await waitFor(async () => !(await rootView(fx2R.hub)).live.busy && rCtxs.some((x) => JSON.stringify(x.messages).includes("def-rec")), 7_000);
    expect((await snap(fx2R.hub, KuloStateDoc))?.pausedChats?.[String(fx2R.hub.rootConversation.id)]).toBeUndefined();
    const before = rCtxs.length;
    expect(await fx2R.hub.retryTurn("root", "res-k")).toEqual({ retried: true });
    expect(rCtxs).toHaveLength(before);
    await fx2R.close();

    const [fg, wk] = [gate(), gate()];
    let [rCalls, wStart, wAb] = [0, false, false];
    const bgCtxs: TranscriptContext[] = [];
    const fx3 = await openHub({
      enableLocalEnv: true,
      respond: async (req, call) => {
        if (isOrchestratorContext(req)) {
          bgCtxs.push(req);
          if (++rCalls === 1) return toolTurn("kulo_dispatch", { command_id: "bg-stop", title: "B", goal: "w", scope: "d", role: "engineer" });
          if (rCalls === 2) await waitGate(fg.promise, call.options?.signal);
          const ab = Boolean(call.options?.signal?.aborted);
          return fauxAssistantMessage(ab ? "" : "done", { stopReason: ab ? "aborted" : "stop" });
        }
        if (!JSON.stringify([req.tools ?? [], ...req.messages.filter((m) => m.role === "system")]).includes("kulo_report")) return "T";
        if (req.messages.some((m) => m.role === "toolResult" && m.toolName === "kulo_report")) return "done";
        wStart = true;
        await waitGate(wk.promise, call.options?.signal);
        wAb = Boolean(call.options?.signal?.aborted);
        return toolTurn("kulo_report", { state: "ready", summary: "ok" });
      },
    });
    await fx3.hub.sendUserMessage("run-bg", { requestId: "bg-s" });
    await waitFor(async () => wStart && rCalls === 2 && (await fx3.hub.getBoardSnapshot()).tickets.length === 1, 8_000);
    await fx3.hub.sendUserMessage("keep-sup", { requestId: "bg-k" });
    await fx3.hub.abortForegroundTurn("root");
    expect([(await fx3.hub.getBoardSnapshot()).tickets[0]?.status, wAb]).toEqual(["running", false]);
    wk.release();
    await waitFor(async () => (await fx3.hub.getBoardSnapshot()).tickets[0]?.status === "ready", 7_000);
    expect(wAb).toBe(false);
    await waitFor(async () => (await rootView(fx3.hub)).messages.find((m) => m.requestId === "bg-k")?.delivery === "paused");
    await fx3.hub.sendUserMessage("change", { requestId: "bg-r" });
    await waitFor(async () => !(await rootView(fx3.hub)).live.busy && !(await rootView(fx3.hub)).messages.find((m) => m.requestId === "bg-k")?.delivery);
    expect(bgCtxs.some((x) => JSON.stringify(x.messages).includes("[KULO_WORKER_RELAY]"))).toBe(true);
  });

  it("tracks response ownership across tools, publications, continuations, recovery, windows", async () => {
    const ent = (id: number, kind: string, extra: Record<string, unknown> = {}): EntryRecord => ({ id, conversationId: 1, kind, ...extra }) as unknown as EntryRecord;
    const inp = (id: number, kind = "kulo.user") => ent(id, kind, { data: { text: "Private input", attachments: [] } });
    const asst = (id: number, calls: Array<{ id: string; name: string }> = [], stopReason = calls.length ? "toolUse" : "stop") =>
      ent(id, "pi.assistant", {
        model: [{
          role: "assistant", stopReason,
          content: [
            { type: "thinking", thinking: "Private thought" },
            { type: "text", text: "Private answer" },
            ...calls.map((c) => ({ type: "toolCall", ...c, arguments: { private: "Private argument" } })),
          ],
        }],
      });
    const pub = (id: number, partId: string, source?: { conversationId: number; callId: string }) =>
      ent(id, "kulo.content_publication", { data: { parts: [{ partId, type: "file", assetId: "a-html", caption: "HTML" }], fallbackText: "HTML", ...(source ? { source } : {}) } });
    const h = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    const legP = (callId: string) => `asset_${h([1, `asset:${h([1, callId])}`]).slice(0, 32)}`;
    const res = (id: number, toolCallId: string) => ent(id, "pi.tool-result", { model: [{ role: "toolResult", toolCallId, toolName: "kulo_dispatch", content: [] }] });
    const PA = [{ id: "p", name: "kulo_publish_asset" }];
    const rc = resolveResponseContext;

    const r1 = rc([inp(1), asst(2, [{ id: "d", name: "kulo_dispatch" }]), res(3, "d"), res(4, "unk"), asst(5), inp(6), res(7, "d"), asst(8)]).responseIds;
    expect([r1.get(3), r1.get(5), r1.has(4), r1.has(7), r1.get(8)]).toEqual([1, 1, false, false, 6]);
    const r2 = rc([inp(1), asst(2, [{ id: "ph", name: "kulo_publish_asset" }]), pub(3, legP("ph")), asst(5)]);
    expect([[...r2.responseIds], r2.currentResponseId]).toEqual([[[2, 1], [3, 1], [5, 1]], undefined]);
    const r3 = rc([
      inp(1),
      asst(2, [{ id: "c", name: "kulo_ui_show" }]),
      pub(3, "c:ui", { conversationId: 1, callId: "c" }),
      pub(4, "un", { conversationId: 1, callId: "miss" }),
      pub(5, "for", { conversationId: 9, callId: "c" }),
      asst(6),
    ]).responseIds;
    expect([r3.get(3), r3.has(4), r3.has(5)]).toEqual([1, false, false]);
    const r4 = rc([inp(1), asst(2, PA), pub(3, "media-notice:done"), pub(4, legP("unrel")), asst(5)]).responseIds;
    expect([r4.has(3), r4.has(4), r4.get(5)]).toEqual([false, false, 1]);

    for (const kind of ["kulo.user", "pi.user", "kulo.worker_relay", "kulo.worker_watchdog", "kulo.media_relay", "kulo.coordinator_event", "kulo.voice.delegation"]) {
      const ids = rc([inp(1), asst(2, PA), inp(3, kind), pub(4, legP("p")), asst(5)]).responseIds;
      expect([ids.has(4), ids.get(2), ids.get(5)], kind).toEqual([false, 1, 3]);
    }
    const rRec = rc([inp(1), inp(2, "kulo.worker_recovery"), asst(3), inp(4), asst(5)]).responseIds;
    expect([rRec.has(3), rRec.get(5)]).toEqual([false, 4]);
    for (const reason of ["stop", "length", "error", "aborted"]) {
      const ids = rc([inp(1), asst(2, [], reason), asst(3, PA), pub(4, legP("p")), asst(5)]).responseIds;
      expect([...ids], reason).toEqual([[2, 1], [3, 3], [4, 3], [5, 3]]);
    }
    expect([rc([inp(1), asst(2, PA), pub(3, legP("p"))]).currentResponseId, rc([inp(1), asst(2, PA), inp(4)]).currentResponseId]).toEqual([1, 4]);

    const hist = new SearchEvidenceHistory();
    hist.projectionEntries([inp(1), asst(2, PA)]);
    const proj = hist.projectionEntries([pub(3, legP("p")), asst(4)]);
    expect(JSON.stringify(proj.slice(0, 2))).not.toMatch(/Private (?:input|answer|thought|argument)/);
    expect(rc(proj).responseIds.get(3)).toBe(1);

    const hCont = new SearchEvidenceHistory();
    hCont.projectionEntries([inp(1), asst(2), asst(3, PA)]);
    expect(rc(hCont.projectionEntries([pub(4, legP("p")), asst(5)])).responseIds.get(5)).toBe(3);
    for (const kind of ["kulo.worker_watchdog", "kulo.coordinator_event", "kulo.voice.delegation", "kulo.worker_recovery"]) {
      const hb = new SearchEvidenceHistory();
      hb.projectionEntries([inp(1), inp(2, kind)]);
      expect(rc(hb.projectionEntries([asst(3)])).responseIds.get(3), kind).toBe(kind === "kulo.worker_recovery" ? undefined : 2);
    }
    const entFn = vi.fn().mockResolvedValue({ items: [asst(12, PA), inp(10, "kulo.worker_relay"), inp(1)], next: "older" });
    const pref = await loadSearchEvidencePrefix({ entries: entFn } as unknown as Pick<Conversation, "entries">, pub(13, legP("p")), ctx);
    expect(pref.map((v) => Number(v.id))).toEqual([1, 10, 12]);
    const restH = new SearchEvidenceHistory();
    restH.remember(pref);
    expect([rc(restH.projectionEntries([pub(13, legP("p")), asst(14)])).responseIds.get(14), entFn.mock.calls.length]).toEqual([10, 1]);
  });
});
