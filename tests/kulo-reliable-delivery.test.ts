import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  LiveDoc, UserEntry,
  type Conversation, type ConversationId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import {
  applyTicketBoardDelta as applyDelta, type HubToClientMessage,
  type TicketRecord,
} from "@kulo/protocol";
import { startKuloHubServer, type KuloHub } from "@kulo/hub";
import {
  ChatAttachmentGrantsDoc, PendingChatAttachmentsDoc,
} from "../packages/hub/src/chat-attachment-deliveries.js";
import { submitAutomaticChatInput as subAuto } from "../packages/hub/src/chat-control.js";
import { queuedChatEntries as qEntries } from "../packages/hub/src/chat-submissions.js";
import { ThreadProjectionClock, type ProjectedThread } from "../packages/hub/src/hub-display-projection.js";
import * as receipts from "../packages/hub/src/delivery-receipts.js";
import {
  DeliveryReceiptDoc, assertValidReplyReference as validRef,
  clientDeliveryIntent as delIntent, type ReliableClientMessage as RelMsg,
} from "../packages/hub/src/delivery-receipts.js";
import { resolveResponseContext as rc } from "../packages/hub/src/response-context.js";
import {
  SearchEvidenceHistory, loadSearchEvidencePrefix as loadPref,
} from "../packages/hub/src/search.js";
import {
  CoordinatorEventEntry, KuloStateDoc,
  WorkerRecoveryEntry, WorkerRelayEntry,
  ownRecordValue, recordProcessedCommand as recCmd,
} from "../packages/hub/src/state.js";
import { HubDeliveryCoordinator } from "../packages/hub/src/hub-delivery-coordinator.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { withHubTestAuth } from "./helpers/hub-auth.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import {
  createHubFixture, isOrchestratorContext,
  sendAndWait, toolTurn,
  type ScriptedFn,
} from "./helpers/hub-harness.js";
import { defaultMockRolesAndClients, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { connectHubWs, wsUpgradeStatus } from "./helpers/net-ws-harness.js";
import {
  createGate, registerCleanup,
  stubEnv, useTempDir,
  waitFor, writeJson,
  writeTree,
} from "./helpers/temp-env.js";

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "",
  });
});
afterEach(() => vi.restoreAllMocks());

const j = path.join;
const eq = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const has = (a: unknown, b: string) => expect(a).toContain(b);
const no = (a: unknown, b: string) => expect(a).not.toContain(b);
const chat = (requestId: string, content = "第一条"): Extract<RelMsg, { type: "chat.send" }> => ({
  type: "chat.send", topicId: "root", requestId, content, whenBusy: "steer",
});
const tk = async (hub: KuloHub, id: string) => (await hub.inspectTicketDetail(id)).ticket;
const rootV = (hub: KuloHub) => hub.getTopicView("root");
const findReq = async (hub: KuloHub, id: string) => (await rootV(hub)).messages.find((m) => m.requestId === id);
const deliv = (hub: KuloHub, msg: RelMsg, who?: string) => hub.deliverClientMessage(msg, who);
const commit = <T>(hub: KuloHub, fn: Parameters<KuloHub["harness"]["commit"]>[0]): Promise<T> => hub.harness.commit(fn as never, ctx);
const snap = (hub: KuloHub, doc: any, key?: any) =>
  (key === undefined ? hub.harness.snapshot(doc, ctx) : hub.harness.snapshot(doc, key, ctx));
const upGet = (fx: DelFx, id: string) => fx.api!.get(`/api/uploads/${id}`);
const saveUp = (hub: KuloHub, name: string, body = name, ownerId = "sender", mimeType?: string) =>
  hub.uploads.saveUpload({ name, bytes: Buffer.from(body), ownerId, ...(mimeType ? { mimeType } : {}) });
const scopesOf = (hub: KuloHub, id: string) => hub.uploads.getUpload(id)?.record.referenceScopes;
const expConf = (hub: KuloHub, msg: RelMsg, who?: string) =>
  expect(deliv(hub, msg, who)).rejects.toMatchObject({ code: "request_intent_conflict" });
const expForb = (hub: KuloHub, msg: RelMsg, who?: string) =>
  expect(deliv(hub, msg, who)).rejects.toMatchObject({ code: "attachment_forbidden", status: 403 });
const expDedup = (hub: KuloHub, msg: RelMsg, extra: Record<string, unknown> = {}, who?: string) =>
  expect(deliv(hub, msg, who)).resolves.toMatchObject({ deduplicated: true, ...extra });

const appendUser = (hub: KuloHub, cid: number, content: string) =>
  commit(hub, (tx) => tx.appendEntry(UserEntry, cid as ConversationId, { model: [{ role: "user", content, timestamp: Date.now() }] }));
const resetMeta = (hub: KuloHub, id: string) =>
  writeJson(j(hub.uploads.dir, `${id}.meta.json`), { ...hub.uploads.getUpload(id)!.record, referenceScopes: [] });

async function waitGate(promise: Promise<void>, signal?: AbortSignal) {
  if (signal?.aborted) return;
  await new Promise<void>((res) => {
    const done = () => (signal?.removeEventListener("abort", done), res());
    signal?.addEventListener("abort", done, { once: true });
    void promise.then(done);
  });
}

const heldOrch: ScriptedFn = async (req, call) => {
  if (isOrchestratorContext(req)) await waitGate(new Promise(() => {}), call.options?.signal);
  const ab = Boolean(call.options?.signal?.aborted);
  return fauxAssistantMessage(ab ? "" : "收到", { stopReason: ab ? "aborted" : "stop" });
};

async function openHub(opts: { stateDir?: string; enableLocalEnv?: boolean; respond?: ScriptedFn; orchestrator?: ScriptedFn; worker?: ScriptedFn } = {}) {
  const dir = opts.stateDir ?? useTempDir();
  const { roles } = defaultMockRolesAndClients();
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
      roles: Object.fromEntries(Object.entries(roles).map(([k, r]) => [k, { ...r, dispatchPolicy: undefined }])),
      model: { defaultProvider: "openai", defaultModel: "delivery-model", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
    },
  });
}
type DelFx = Awaited<ReturnType<typeof openHub>>;

async function openCli(fx: DelFx, query = "", awaitSnap = true) {
  const ws = await connectHubWs(`${fx.server!.clientWsUrl}${query}`);
  const wait = <T extends HubToClientMessage["type"]>(
    type: T, match: (m: Extract<HubToClientMessage, { type: T }>) => boolean = () => true, after = 0,
  ) => ws.waitForJson<Extract<HubToClientMessage, { type: T }>>((m) => m.type === type && match(m as never), { timeoutMs: 6_000, after });
  if (awaitSnap) await wait("hub.snapshot");
  return {
    ...ws, wait,
    ack: (id: string) => wait("hub.ack", (m) => m.requestId === id),
    err: (id: string) => wait("hub.error", (m) => m.requestId === id),
    cAck: (id: string, dup?: boolean) => wait("hub.ack", (m) => m.commandId === id && (dup === undefined || m.deduplicated === dup)),
    cErr: (id: string) => wait("hub.error", (m) => m.commandId === id),
  };
}

const flushWs = (ws: WebSocket) => new Promise<void>((r) => (ws.once("pong", () => r()), ws.ping()));

function failCommit() {
  const write = receipts.writeDeliveryReceipt;
  return vi.spyOn(receipts, "writeDeliveryReceipt").mockImplementation(async (...args) => {
    await write(...args);
    if (args[1]?.action === "chat.send" && args[3] === "complete") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
}

function pauseSnap(hub: KuloHub, orig: KuloHub["getFullClientSnapshot"]) {
  const [entered, resume] = [createGate(), createGate()];
  vi.spyOn(hub, "getFullClientSnapshot").mockImplementationOnce(async (...args) => {
    const s = await orig(...args);
    entered.resolve();
    await resume.promise;
    return s;
  });
  return { entered, resume };
}

async function schedTicket(fx: DelFx, memberId: string, id = "sched-1", repeatEverySeconds?: number) {
  const t = await fx.hub.dispatchTicket({
    commandId: id, title: id, goal: "g", scope: fx.stateDir, memberId,
    executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...(repeatEverySeconds === undefined ? {} : { repeatEverySeconds }),
  });
  await waitFor(async () => (await tk(fx.hub, t.id)).waiting?.reason === "time");
  return t;
}

const retireCache = (hub: KuloHub) =>
  commit(hub, async (tx) => {
    const s = await tx.doc(KuloStateDoc);
    for (let i = 0; i < 300; i++) recCmd(s, `cache-${i}`, "unused", "test");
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
    writeJson(j(fx.stateDir, "tsconfig.json"), { compilerOptions: { paths } });
    const child = spawnSync(
      process.execPath,
      ["--import", createRequire(import.meta.url).resolve("tsx"), fileURLToPath(new URL("./helpers/crash-chat-attachment-commit.ts", import.meta.url)), fx.stateDir, boundary, reqId, ...atts.map((a) => a.id)],
      { cwd: fx.stateDir, env: { PATH: process.env.PATH, TMPDIR: os.tmpdir() }, encoding: "utf8", timeout: 15_000 },
    );
    eq([child.error, child.signal], [undefined, "SIGKILL"], child.stderr);

    if (boundary === "before") fs.renameSync(secondFile, `${secondFile}.offline`);
    const rest = await openHub({ stateDir: fx.stateDir });
    if (boundary === "before") {
      eq([await rest.hub.hasSubmittedRequest("root", reqId), (await upGet(rest, atts[0]!.id)).status, rest.hub.uploads.canReadUpload(atts[0]!.id, "agent:test", (s) => s === scope)],
        [false, 403, false]);
      fs.renameSync(`${secondFile}.offline`, secondFile);
    } else {
      eq(await rest.hub.hasSubmittedRequest("root", reqId), true);
      for (const a of atts) eq((await upGet(rest, a.id)).status, 200);
    }
    const msg = { ...chat(reqId, "crash test"), attachments: atts };
    const first = await deliv(rest.hub, msg, "sender");
    await expDedup(rest.hub, msg, { submissionId: first.submissionId }, "sender");
    for (const a of atts)
      eq([(await upGet(rest, a.id)).text, rest.hub.uploads.canReadUpload(a.id, "agent:test", (s) => s === scope)], [a.name, true]);
    await waitFor(async () => (await rootV(rest.hub)).messages.filter((r) => r.requestId === reqId).length === 1);
  }, 25_000);

  it.each(["retry", "restart"] as const)("publishes interrupted chat attachments cleanly on %s", async (recovery) => {
    const fx = await openHub();
    const owner = "device-a";
    const assets = ["one.txt", "two.txt"].map((n) => saveUp(fx.hub, n, n, owner));
    const msg = { ...chat("int-att"), attachments: assets };
    const intent = delIntent(msg, owner)!;
    const scope = `conversation:${fx.hub.rootConversation.id}`;
    const fault = failCommit();
    await expect(deliv(fx.hub, msg, owner)).rejects.toThrow("disk full");
    eq([await fx.hub.hasSubmittedRequest("root", intent.id), (await snap(fx.hub, DeliveryReceiptDoc, intent.key))?.phase],
      [false, "admitted"]);
    for (const a of assets)
      eq([scopesOf(fx.hub, a.id), (await upGet(fx, a.id)).status, fx.hub.uploads.canReadUpload(a.id, "agent:test", (s) => s === scope)], [[], 403, false]);
    await expConf(fx.hub, msg, "another");
    await expConf(fx.hub, { ...msg, attachments: [assets[0]!] }, owner);
    fault.mockRestore();

    let rest = fx;
    if (recovery === "restart") {
      await fx.close();
      rest = await openHub({ stateDir: fx.stateDir });
    } else {
      await deliv(rest.hub, msg, owner);
    }
    eq([await rest.hub.hasSubmittedRequest("root", intent.id), (await snap(rest.hub, PendingChatAttachmentsDoc))?.messages],
      [true, {}]);
    for (const a of assets) eq([scopesOf(rest.hub, a.id), (await upGet(rest, a.id)).text], [[scope], a.name]);
    const [p1, p2] = await Promise.all([deliv(rest.hub, msg, owner), deliv(rest.hub, msg, owner)]);
    mo(p1, { deduplicated: true, submissionId: p2.submissionId });
    await waitFor(async () => Boolean(await findReq(rest.hub, intent.id)));
  });

  it("enforces transfer revocation, admission ordering, replay/history repair, scopes & excerpts", async () => {
    expect(() => validRef({ messageId: 1, role: "assistant", text: "p", excerpt: true })).not.toThrow();
    expect(() => validRef({ messageId: 1, role: "assistant", text: "f" })).not.toThrow();
    expect(() => validRef({ messageId: 1, role: "assistant", text: "x", excerpt: "yes" })).toThrow();

    const fx = await openHub();
    const { hub } = fx;
    const topic = await hub.createTopic("S");
    const [src, sec, exist] = [saveUp(hub, "source.txt", "source", "src-owner"), saveUp(hub, "second.txt", "second"), saveUp(hub, "existing.txt", "already shared")];
    const rootScope = `conversation:${hub.rootConversation.id}`;
    hub.uploads.bindAttachments([src], `conversation:${topic.conversationId}`, "src-owner");
    hub.uploads.bindAttachments([exist], rootScope, "sender");

    const blkMsg = { ...chat("int-src"), attachments: [src, exist, sec] };
    const fault = failCommit();
    await expect(deliv(hub, blkMsg, "sender")).rejects.toThrow("disk full");
    fault.mockRestore();
    no(scopesOf(hub, src.id), rootScope);
    eq((await upGet(fx, exist.id)).text, "already shared");
    await hub.deleteTopic(topic.id);
    await expForb(hub, blkMsg, "sender");
    eq([scopesOf(hub, sec.id), (await upGet(fx, src.id)).status], [[], 403]);
    await expect(deliv(hub, { ...chat("third-tx"), attachments: [src] }, "third")).rejects.toMatchObject({ status: 403 });

    fx.scripted!.setHandlers({
      orchestrator: [
        () => toolTurn("tool_search", { query: "kulo_inspect_asset", limit: 3 }),
        () => fauxAssistantMessage([fauxToolCall("kulo_inspect_asset", { asset_id: src.id }), fauxToolCall("kulo_inspect_asset", { asset_id: exist.id })], { stopReason: "toolUse" }),
        () => "ok",
      ],
    });
    await sendAndWait(hub, "check");
    const checks = (await hub.rootConversation.context(ctx)).messages.filter((r) => r.role === "toolResult" && r.toolName === "kulo_inspect_asset");
    expect(checks).toHaveLength(2);
    expect(checks).toContainEqual(expect.objectContaining({ isError: true, content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("尚未收到这份附件") })]) }));
    expect(checks).toContainEqual(expect.objectContaining({ isError: false, content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("already shared") })]) }));

    const ordA = ["open.txt", "close.txt"].map((n) => saveUp(hub, n));
    const [ord1, ord2] = [{ ...chat("ord-1"), attachments: ordA }, { ...chat("ord-2"), attachments: [ordA[1]!] }];
    const f2 = failCommit();
    for (const m of [ord1, ord2]) await expect(deliv(hub, m, "sender")).rejects.toThrow("disk full");
    f2.mockRestore();

    const recvT = await hub.createTopic("R");
    const note = saveUp(hub, "note.txt", "doc", "init-s");
    const { id, name, kind, mimeType, size, url } = note;
    const repMsg = { ...chat("pre-bind"), topicId: recvT.id, attachments: [{ id, name, kind, mimeType, size, url }] };
    const repI = delIntent(repMsg, "init-s")!;
    const repOrig = await deliv(hub, repMsg, "init-s");
    await commit(hub, async (tx) => {
      (await tx.doc(DeliveryReceiptDoc, repI.key, {})).continuation = {};
      delete (await tx.doc(ChatAttachmentGrantsDoc)).byAsset[note.id];
    });
    const noteMeta = j(hub.uploads.dir, `${note.id}.meta.json`);
    const noteRec = hub.uploads.getUpload(note.id)!.record;

    const exA = saveUp(hub, "ex.txt", "hello excerpt", "u1", "text/plain");
    const replyTo = { messageId: 1, role: "assistant" as const, text: "first", excerpt: true };
    const exI = delIntent({ type: "chat.send", topicId: "root", content: "q", attachments: [exA], replyTo, requestId: "req-ex" }, "u1");
    fx.scripted!.setHandlers({ orchestrator: () => "ok" });
    await sendAndWait(hub, "q", { topicId: "root", principalId: "u1", requestId: "req-ex", attachments: [exA], replyTo, deliveryIntent: exI });

    await fx.close();
    writeJson(noteMeta, { ...noteRec, referenceScopes: [] });
    const rest = await openHub({ stateDir: fx.stateDir });
    const rh = rest.hub;
    await expForb(rh, blkMsg, "sender");
    eq([(await snap(rh, PendingChatAttachmentsDoc))?.messages, (await upGet(rest, src.id)).status, (await upGet(rest, exist.id)).text],
      [{}, 403, "already shared"]);
    await waitFor(async () => {
      const ids = (await rootV(rh)).messages.filter((r) => r.role === "user").map((r) => r.requestId);
      return ids.includes(ord1.requestId) && ids.includes(ord2.requestId) && ids.indexOf(ord1.requestId) < ids.indexOf(ord2.requestId);
    });
    eq((await findReq(rh, "req-ex"))?.replyTo, replyTo);
    eq([rh.uploads.canReadUpload(exA.id, "u1"), rh.uploads.canReadUpload(exA.id, "u2")], [true, true]);

    await expConf(rh, repMsg, "other");
    await expConf(rh, { ...repMsg, topicId: "root" }, "init-s");
    await expDedup(rh, repMsg, { submissionId: repOrig.submissionId }, "init-s");
    eq(scopesOf(rh, note.id), [`conversation:${recvT.conversationId}`]);

    await waitFor(async () => !(await rootV(rh)).live.busy);
    const [hSh, hPr] = [saveUp(rh, "sh.txt", "sent", "h-own"), saveUp(rh, "pr.txt", "priv", "h-own")];
    const hMsg = { ...chat("hist-rep"), attachments: [hSh] };
    const hI = delIntent(hMsg, "h-own")!;
    await deliv(rh, hMsg, "h-own");
    const origSub = await waitFor(async () => {
      const s = await commit<any>(rh, (tx) => tx.submissionByRequest(rh.rootConversation.id, hI.id));
      return s?.type === "input" && s.entry ? s : undefined;
    });
    await commit(rh, async (tx) => {
      await tx.appendEntry(KuloUserEntry, rh.rootConversation.id, { data: { kuloContentVersion: 1, text: hMsg.content, requestId: hI.id, attachments: [hPr] } });
      (await tx.doc(DeliveryReceiptDoc, hI.key, {})).continuation = {};
      delete (await tx.doc(ChatAttachmentGrantsDoc)).byAsset[hSh.id];
    });
    resetMeta(rh, hSh.id);
    const win = await rh.getTopicMessageWindow("root", Number(origSub?.entry));
    expect(win.messages).toContainEqual(expect.objectContaining({ id: Number(origSub?.entry), attachments: [hSh] }));
    eq([scopesOf(rh, hSh.id), scopesOf(rh, hPr.id)], [[rootScope], []]);

    const liveT = await rh.createTopic("T");
    const [vis, workOnly, retired] = ["s", "w", "r"].map((n) => saveUp(rh, `${n}.txt`, n, "src-d"));
    rh.uploads.bindAttachments([vis!, retired!], `conversation:${liveT.conversationId}`, "src-d");
    rh.uploads.bindAttachments([workOnly!], "ticket:worker", "src-d");
    await expect(deliv(rh, { ...chat("fwd-vis"), attachments: [vis!] }, "other-d")).resolves.toHaveProperty("submissionId");
    await rh.deleteTopic(liveT.id);
    for (const a of [workOnly!, retired!]) await expForb(rh, { ...chat(`fwd-${a.id}`), attachments: [a] }, "other-d");
  });

  it("enforces ACK-lost recovery, conflicts, principal binding, migration, rollback & WS errors", async () => {
    const held = await openHub({ respond: heldOrch });
    const c1 = await openCli(held);
    const id1 = (await c1.wait("hub.snapshot")).deliveryIdentity;
    c1.send(chat("lost-ack"));
    await c1.close();
    const origSubId = await waitFor(async () => {
      const r = await snap(held.hub, DeliveryReceiptDoc, delIntent(chat("lost-ack"))!.key);
      return typeof r?.ack.submissionId === "number" && r.ack.submissionId > 0 ? r.ack.submissionId : undefined;
    });
    await held.close();
    const r1 = await openHub({ stateDir: held.stateDir });
    const c2 = await openCli(r1);
    eq((await c2.wait("hub.snapshot")).deliveryIdentity, id1);
    c2.send(chat("lost-ack"));
    mo(await c2.ack("lost-ack"), { submissionId: origSubId, deduplicated: true });
    c2.send(chat("second", "第二条"));
    await c2.ack("second");
    await waitFor(async () => (await rootV(r1.hub)).messages.filter((i) => i.role === "user").map((i) => i.requestId).join(",") === "lost-ack,second");
    await r1.close();

    const fx = await openHub();
    const { hub } = fx;
    const orig = chat("same-id");
    const acc = await deliv(hub, orig);
    await expDedup(hub, { content: orig.content, requestId: orig.requestId, topicId: "root", type: "chat.send" }, { submissionId: acc.submissionId });
    no(JSON.stringify(await snap(hub, DeliveryReceiptDoc, delIntent(orig)!.key)), orig.content);
    for (const v of [
      { ...orig, content: "rep" },
      { ...orig, attachments: [{ id: "miss", name: "o.txt", kind: "file" as const, mimeType: "text/plain", size: 2, url: "/api/uploads/miss" }] },
      { ...orig, targetDeviceId: "other" },
      { type: "chat.retry" as const, topicId: "root", requestId: "same-id" },
    ]) await expect(deliv(hub, v)).rejects.toMatchObject({ code: "request_intent_conflict", status: 409 });

    const [p1, p2] = await Promise.all([deliv(hub, chat("co-1")), deliv(hub, chat("co-1"))]);
    mo(p2, { submissionId: p1.submissionId, deduplicated: true });
    const [okC, badC] = await Promise.allSettled([deliv(hub, chat("col", "a")), deliv(hub, chat("col", "b"))]);
    eq([okC.status, badC],
      ["fulfilled", expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "request_intent_conflict" }) })]);

    const pChat = chat("p-chat", "a");
    await deliv(hub, pChat, "dev-a");
    await expConf(hub, pChat, "dev-b");
    const pTick = await schedTicket(fx, (await saveFixtureMember(hub)).id, "p-task");
    const pSteer: RelMsg = { type: "ticket.steer", ticketId: pTick.id, commandId: "p-cmd", text: "a" };
    await deliv(hub, pSteer, "dev-a");
    await expConf(hub, pSteer, "dev-b");
    await expConf(hub, { type: "ticket.stop", ticketId: pTick.id, commandId: "p-cmd" }, "dev-b");

    const legMsg = chat("leg-in", "old");
    const legAcc = await deliv(hub, legMsg);
    await commit(hub, (tx) => tx.retireDoc(DeliveryReceiptDoc, delIntent(legMsg)!.key));
    await expConf(hub, { ...legMsg, content: "bad" }, "other");
    await expConf(hub, { ...legMsg, targetDeviceId: "other-t" });
    await expDedup(hub, legMsg, { submissionId: legAcc.submissionId });

    const migMsg = chat("p-mig");
    await deliv(hub, migMsg, "dev-a");
    const migI = delIntent(migMsg, "dev-a")!;
    const migRec = (await snap(hub, DeliveryReceiptDoc, migI.key))!;
    await commit(hub, async (tx) => {
      await tx.retireDoc(DeliveryReceiptDoc, migI.key);
      const old = await tx.doc(DeliveryReceiptDoc, migI.legacyKey, { fingerprint: migI.legacyFingerprint, action: migI.action });
      Object.assign(old, { phase: migRec.phase, ack: { ...migRec.ack }, continuation: { ...migRec.continuation } });
    });
    await expDedup(hub, migMsg, { submissionId: migRec.ack.submissionId }, "dev-a");
    await expConf(hub, migMsg, "dev-b");

    const wrSpy = vi.spyOn(receipts, "writeDeliveryReceipt").mockRejectedValueOnce(new Error("interrupted"));
    await expect(deliv(hub, chat("atomic"))).rejects.toThrow("interrupted");
    eq(await commit(hub, (tx) => tx.submissionByRequest(hub.rootConversation.id, "atomic")), undefined);
    wrSpy.mockRestore();
    await deliv(hub, chat("atomic"));

    const ws = await openCli(fx);
    ws.send(chat("wire-c"));
    await ws.ack("wire-c");
    ws.send(chat("wire-c", "c"));
    mo(await ws.err("wire-c"), { code: "request_intent_conflict", status: 409, retryable: false });
    const delSpy = vi.spyOn(hub, "deliverClientMessage");
    for (const [id, err, exp] of [
      ["transient", Object.assign(new Error("unavail"), { status: 503 }), { status: 503, retryable: true }],
      ["sqlite-lock", Object.assign(new Error("locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 }), { status: 503, retryable: true }],
      ["business", new Error("rejected"), { status: 400, retryable: false }],
    ] as const) {
      delSpy.mockRejectedValueOnce(err);
      ws.send(chat(id));
      mo(await ws.err(id), exp);
    }
    delSpy.mockRestore();
    ws.send(chat("transient"));
    await ws.ack("transient");
  });

  it("persists ticket, abort/retry, schedule & deleted-topic receipts across restarts", async () => {
    const fx = await openHub();
    const { hub } = fx;
    const member = await saveFixtureMember(hub);
    const [tSteer, tOld, tInt, tClose, tSStop, tSDel, tSPart, tSDone] = await Promise.all(
      ([["ts"], ["to"], ["ti"], ["tc"], ["ss", 60], ["sd", 60], ["sp", 60], ["sn"]] as const).map(([id, rep]) => schedTicket(fx, member.id, id, rep)),
    );
    const steerCmd: RelMsg = { type: "ticket.steer", commandId: "st-1", ticketId: tSteer.id, text: "a" };
    const retryCmd: RelMsg = { type: "ticket.retry", commandId: "rt-1", ticketId: tSteer.id };
    for (const m of [steerCmd, retryCmd, { type: "ticket.stop", commandId: "sp-l", ticketId: tSteer.id } as const]) await deliv(hub, m);
    const stoppedBefore = await tk(hub, tSteer.id);

    const oldStop: RelMsg = { type: "ticket.stop", commandId: "os-1", ticketId: tOld.id, reason: "s" };
    await deliv(hub, oldStop);
    await commit(hub, async (tx) => {
      const n = (await tx.doc(KuloStateDoc)).tickets[tOld.id]!;
      Object.assign(n, { runEpoch: n.runEpoch + 1, status: "ready", latestReport: { state: "ready", summary: "d", at: Date.now() } });
      delete n.stoppedReason;
    });
    const newerEpoch = (await tk(hub, tOld.id)).runEpoch;

    const intStop: RelMsg = { type: "ticket.stop", commandId: "is-1", ticketId: tInt.id };
    vi.spyOn(hub.mediaJobs, "list").mockRejectedValueOnce(new Error("disc"));
    await expect(deliv(hub, intStop)).rejects.toThrow("disc");
    const intEpoch = (await tk(hub, tInt.id)).runEpoch;

    await commit(hub, async (tx) => ((await tx.doc(KuloStateDoc)).tickets[tClose.id]!.status = "ready"));
    const closeCmd: RelMsg = { type: "ticket.close", ticketId: tClose.id, commandId: "cl-1", kind: "obsolete", reason: "ok" };
    await deliv(hub, closeCmd);
    const origClosure = (await tk(hub, tClose.id)).closure;

    const sStopCmd: RelMsg = { type: "schedule.stop", ticketId: tSStop.id, commandId: "ss-1" };
    const sDelCmd: RelMsg = { type: "schedule.delete", ticketId: tSDel.id, commandId: "sd-1" };
    const ws = await openCli(fx);
    ws.send(sStopCmd);
    await ws.cAck("ss-1");
    ws.send(sDelCmd);
    await ws.close();
    await waitFor(async () => ((await tk(hub, tSDel.id)).schedule?.deletedAt ?? 0) > 0);
    const sDelAt = (await tk(hub, tSDel.id)).schedule!.deletedAt;

    const sPartCmd: RelMsg = { type: "schedule.delete", ticketId: tSPart.id, commandId: "sp-1" };
    vi.spyOn(hub.mediaJobs, "list").mockRejectedValueOnce(new Error("int-sched"));
    await expect(deliv(hub, sPartCmd)).rejects.toThrow("int-sched");
    const sPartEp = (await tk(hub, tSPart.id)).runEpoch;

    const doneRep = { state: "ready" as const, summary: "keep", at: Date.now() };
    await commit(hub, async (tx) => {
      const cur = (await tx.doc(KuloStateDoc)).tickets[tSDone.id]!;
      Object.assign(cur, { status: "ready", latestReport: doneRep, waiting: undefined });
      cur.schedule!.nextRunAt = null;
    });
    const sDoneCmd: RelMsg = { type: "schedule.delete", ticketId: tSDone.id, commandId: "sn-1" };
    await deliv(hub, sDoneCmd);

    await retireCache(hub);
    await fx.close();

    const r = await openHub({ stateDir: fx.stateDir });
    const rh = r.hub;
    await expDedup(rh, steerCmd, { ticketId: tSteer.id });
    await expDedup(rh, retryCmd, { ticketId: tSteer.id });
    mo(await tk(rh, tSteer.id), { status: "stopped", runEpoch: stoppedBefore.runEpoch });
    await expConf(rh, { ...steerCmd, text: "chg" });

    await expDedup(rh, oldStop);
    mo(await tk(rh, tOld.id), { status: "ready", runEpoch: newerEpoch });
    await deliv(rh, intStop);
    eq([(await tk(rh, tInt.id)).runEpoch, (await snap(rh, DeliveryReceiptDoc, delIntent(intStop)!.key))?.phase],
      [intEpoch, "complete"]);

    await expDedup(rh, closeCmd);
    eq((await tk(rh, tClose.id)).closure, origClosure);
    await expConf(rh, { ...closeCmd, reason: "chg" });

    const rWs = await openCli(r);
    rWs.send(sStopCmd);
    mo(await rWs.cAck("ss-1"), { deduplicated: true, ticketId: tSStop.id });
    rWs.send(sDelCmd);
    mo(await rWs.cAck("sd-1"), { deduplicated: true, ticketId: tSDel.id });
    eq((await tk(rh, tSDel.id)).schedule?.deletedAt, sDelAt);
    await expConf(rh, { ...sStopCmd, type: "schedule.delete" });
    await expDedup(rh, sPartCmd);
    eq((await tk(rh, tSPart.id)).runEpoch, sPartEp);
    await expDedup(rh, sDoneCmd);
    mo(await tk(rh, tSDone.id), { status: "ready", latestReport: doneRep });

    const [removed, valid] = [await rh.createTopic("D"), await rh.createTopic("V")];
    const cDel = await openCli(r, `?topic=${removed.id}`);
    const ident = (await cDel.wait("hub.snapshot")).deliveryIdentity;
    await rh.deleteTopic(removed.id);
    const mark = cDel.mark();
    cDel.send({ type: "state.sync", requestId: "sync-del" });
    mo(await cDel.wait("hub.snapshot", () => true, mark), { activeTopicId: "root", deliveryIdentity: ident });
    cDel.send({ type: "chat.send", topicId: removed.id, content: "x", requestId: "del-m" });
    mo(await cDel.err("del-m"), { code: "topic_deleted", status: 404, retryable: false });
    cDel.send({ type: "chat.send", topicId: valid.id, content: "ok", requestId: "ok-m" });
    mo(await cDel.ack("ok-m"), { topicId: valid.id });

    const cMiss = await openCli(r, "?topic=other-hub-topic");
    mo(await cMiss.wait("hub.snapshot"), { activeTopicId: "root" });
    cMiss.send({ type: "chat.send", topicId: "other-hub-topic", content: "x", requestId: "miss-m" });
    mo(await cMiss.err("miss-m"), { code: "topic_not_found", status: 404, retryable: false });

    const snapSpy = vi.spyOn(rh, "getFullClientSnapshot").mockRejectedValueOnce(new Error("snap fail"));
    const cErr = await openCli(r, `?topic=${valid.id}`, false);
    mo(await cErr.wait("hub.error"), { message: "snap fail" });
    expect(snapSpy).toHaveBeenCalledTimes(1);
    cErr.send({ type: "state.sync", requestId: "rec-snap" });
    mo(await cErr.wait("hub.snapshot"), { activeTopicId: valid.id });
    await r.close();

    const h = await openHub({ respond: heldOrch });
    const hh = h.hub;
    await deliv(hh, chat("first-run"));
    await waitFor(async () => (await rootV(hh)).live.busy);
    const qLeg = chat("leg-q", "q");
    await deliv(hh, qLeg);
    await commit(hh, (tx) => tx.retireDoc(DeliveryReceiptDoc, delIntent(qLeg)!.key));
    await expConf(hh, { ...qLeg, content: "bad" }, "other");
    await expDedup(hh, qLeg);

    const oldAb: RelMsg = { type: "chat.abort", topicId: "root", requestId: "old-ab" };
    const abSpy = vi.spyOn(hh.harness, "abortTask").mockRejectedValueOnce(new Error("int-ab"));
    await expect(deliv(hh, oldAb)).rejects.toThrow("int-ab");
    await deliv(hh, { type: "chat.abort", topicId: "root", requestId: "new-ab" });
    const oldRt: RelMsg = { type: "chat.retry", topicId: "root", requestId: "old-rt" };
    await deliv(hh, oldRt);
    await waitFor(async () => (await rootV(hh)).live.busy);
    const runTask = (await snap(hh, LiveDoc, hh.rootConversation.id))?.run?.taskId;
    const before = abSpy.mock.calls.length;
    await deliv(hh, oldAb);
    eq([abSpy.mock.calls.length, (await snap(hh, LiveDoc, hh.rootConversation.id))?.run?.taskId], [before, runTask]);

    await deliv(hh, { type: "chat.abort", topicId: "root", requestId: "stop-rt" });
    await retireCache(hh);
    await h.close();
    const h2 = await openHub({ stateDir: h.stateDir, respond: heldOrch });
    await expDedup(h2.hub, oldRt);
    eq((await rootV(h2.hub)).live.busy, false);
    expect((await snap(h2.hub, KuloStateDoc))?.pausedChats?.[String(h2.hub.rootConversation.id)]).toBeDefined();
  });
});

describe("WebSocket Subscriptions, Ticket Deltas, ACK Attribution & HTTP/WS Security", () => {
  it("invalidates old attachment projections only on withdrawal of a committed scope", async () => {
    const fx = await openHub({ enableLocalEnv: false });
    const { hub } = fx;
    const initial = await rootV(hub);
    const attachment = saveUp(hub, "scope.txt");
    await deliv(hub, { ...chat("sent-grant"), attachments: [attachment] }, "sender");
    await hub.rootConversation.waitForIdle(ctx);
    const granted = await rootV(hub);
    const visible = granted.messages.find(m => m.requestId === "sent-grant")!;
    eq(visible.attachments?.map(a => a.id), [attachment.id]);
    eq(granted.privacyRevision, initial.privacyRevision);
    const old = await hub.getTopicHistory("root", visible.id + 1);
    has(JSON.stringify(old), attachment.id);
    const ws = await openCli(fx);
    await commit(hub, async tx => { delete (await tx.doc(ChatAttachmentGrantsDoc)).byAsset[attachment.id]; });
    const revoked = await rootV(hub);
    no(JSON.stringify(revoked.messages), attachment.id);
    expect(revoked.privacyRevision).toBeGreaterThan(old.privacyRevision);
    const frame = await ws.wait("hub.messages", m => m.privacyRevision === revoked.privacyRevision);
    no(JSON.stringify(frame), attachment.id);
    no(JSON.stringify(await hub.getTopicHistory("root", visible.id + 1)), attachment.id);
  });

  it("keeps live deltas independent, updates edited rows without new ids and distinguishes evictions from revocations", () => {
    const clock = new ThreadProjectionClock();
    const cm = { redactionRevision: 0 };
    const uploads = { revision: 0, chatRevocations: 0 };
    const row = (id: number, text = "visible") => ({ id, role: "user" as const, text });
    const view = { conversation: { id: 9 }, docs: {}, entries: [{ id: 1 }, { id: 3 }], before: "cursor" };
    const project = (messages: ProjectedThread["messages"], streamingText: string, previous?: ProjectedThread) =>
      clock.project(view as never, { connectionManager: cm, uploads, messages: () => messages,
        live: () => ({ busy: true, streamingText, queuedCount: 0, activeTools: [] }) }, previous);
    const initial = project([row(1), row(3), row(-42)], "a");
    const live = project(initial.messages, "ab", initial);
    eq(initial.projection.maxCommittedEntryId, 3);
    eq(live.projection.messagesRevision, initial.projection.messagesRevision);
    expect(live.projection.liveRevision).toBeGreaterThan(initial.projection.liveRevision);
    expect(live.projection.runCursor!.runSeq).toBeGreaterThan(initial.projection.runCursor!.runSeq);
    eq(live.projection.runCursor!.runId, initial.projection.runCursor!.runId);
    const edited = project([row(1), row(3, "edited")], "ab", live);
    expect(edited.projection.messagesRevision).toBeGreaterThan(live.projection.messagesRevision);
    eq(edited.projection.liveRevision, live.projection.liveRevision);
    view.entries = [{ id: 3 }, { id: 4 }];
    const moved = project([row(3, "edited"), row(4)], "ab", edited);
    expect(moved.projection.tombstones).toBeUndefined();
    cm.redactionRevision++;
    const masked = project([row(4)], "ab", moved);
    expect(masked.projection.privacyRevision).toBeGreaterThan(moved.projection.privacyRevision);
    eq(masked.projection.tombstones, [{ entryId: 3, revision: masked.projection.privacyRevision, reason: "revoked" }]);
    eq(project([row(3), row(4)], "abc", masked).messages.map(m => m.id), [4]);
  });

  it("signs a projection once across WS, REST history and selection, invalidating old privacy and restart epochs", async () => {
    const f = await openHub({ enableLocalEnv: false });
    const { hub } = f;
    const ws = await openCli(f);
    const initial = await ws.wait("hub.snapshot");
    mo(initial, { streamEpoch: expect.any(String), messagesRevision: expect.any(Number), liveRevision: expect.any(Number),
      privacyRevision: expect.any(Number), maxCommittedEntryId: 0, runCursor: null });
    const sample = "synthetic redactable part";
    await appendUser(hub, initial.activeConversationId!, sample);
    const update = await ws.wait("hub.messages", f => f.messages.some(m => m.text === sample));
    const id = update.messages.at(-1)!.id;
    const stamp = {
      streamEpoch: initial.streamEpoch, privacyRevision: initial.privacyRevision, maxCommittedEntryId: id,
      messagesRevision: update.messagesRevision, liveRevision: update.liveRevision, runCursor: null,
    };
    expect(update.messagesRevision).toBeGreaterThan(initial.messagesRevision!);
    mo(await ws.wait("hub.live", f => f.messagesRevision === update.messagesRevision), stamp);
    ws.send({ type: "topic.select", topicId: "root", selectionVersion: 1, requestId: "reselect" });
    mo(await ws.wait("hub.messages", f => f.selectionVersion === 1), stamp);
    mo(await ws.wait("hub.live", f => f.selectionVersion === 1), stamp);
    for (const suffix of [`?before=${id + 1}`, `/${id}`]) {
      mo((await f.api!.get("/api/topics/root/messages" + suffix)).data, stamp);
    }
    const entered = createGate(), release = createGate();
    const cards = hub.uiCards.snapshot.bind(hub.uiCards);
    const spy = vi.spyOn(hub.uiCards, "snapshot").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return cards(...args);
    });
    const oldPage = hub.getTopicHistory("root", id + 1);
    await entered.promise;
    hub.connectionManager.rememberSecrets([sample]);
    release.resolve();
    await expect(oldPage).rejects.toMatchObject({ code: "conversation_query_changed" });
    spy.mockRestore();
    const masked = await rootV(hub);
    expect(masked.privacyRevision).toBeGreaterThan(initial.privacyRevision!);
    expect(masked.messagesRevision).toBeGreaterThan(update.messagesRevision!);
    no(JSON.stringify(masked), sample);
    no(JSON.stringify(await hub.getTopicHistory("root", id + 1)), sample);
    await ws.close();
    await f.close();
    const restarted = await openHub({ stateDir: f.stateDir, enableLocalEnv: false });
    expect((await rootV(restarted.hub)).streamEpoch).not.toBe(initial.streamEpoch);
  });

  it("handles early subscriptions, select/sync races, shared watches & redacted deltas", async () => {
    const fx = await openHub({ enableLocalEnv: false });
    const { hub } = fx;
    const starting = createGate();
    const origFull = hub.getFullClientSnapshot.bind(hub);
    const reads = vi.spyOn(hub, "getFullClientSnapshot").mockImplementation(async (...args) => {
      const s = await origFull(...args);
      await starting.promise;
      return s;
    });
    const updates = vi.spyOn(hub.settingsAssistant, "updateContext");
    const subCtx = { module: "workers", hasUnsavedChanges: false, appearance: "light", clientId: "early-c" } as const;
    const [aband, conn] = await Promise.all([openCli(fx, "", false), openCli(fx, "", false)]);
    aband.send({ type: "settings.assistant.subscribe", context: { ...subCtx, clientId: "ab" }, requestId: "ab" });
    conn.send({ type: "settings.assistant.subscribe", context: subCtx, requestId: "early" });
    await Promise.all([flushWs(aband.ws), flushWs(conn.ws)]);
    await aband.close();
    starting.resolve();
    eq((await conn.wait("hub.snapshot")).supportsPing, true);
    await conn.wait("hub.settings_assistant", (m) => m.requestId === "early");
    await conn.ack("early");
    eq(updates.mock.calls.map(([v]) => v.clientId), ["early-c"]);
    const beforePing = reads.mock.calls.length;
    conn.send({ type: "client.ping", requestId: "hb" });
    await conn.ack("hb");
    expect(reads.mock.calls).toHaveLength(beforePing);
    reads.mockRestore();

    const [a, b] = [await hub.createTopic("A"), await hub.createTopic("B")];
    const c = await openCli(fx);
    const syncP = pauseSnap(hub, origFull);
    const [oldSel, readSel] = [createGate(), createGate()];
    const origV = hub.getTopicView.bind(hub);
    const viewSpy = vi.spyOn(hub, "getTopicView").mockImplementation(async (...args) => {
      const r = await origV(...args);
      if (args[0] === a.id) {
        readSel.resolve();
        await oldSel.promise;
      }
      return r;
    });
    c.send({ type: "state.sync", requestId: "old-s" });
    await syncP.entered.promise;
    c.send({ type: "topic.select", topicId: a.id, selectionVersion: 1, requestId: "sel-a" });
    await readSel.promise;
    c.send({ type: "topic.select", topicId: b.id, selectionVersion: 2, requestId: "sel-b" });
    await c.ack("sel-b");
    oldSel.resolve();
    syncP.resume.resolve();
    viewSpy.mockRestore();
    await Promise.all([c.ack("sel-a"), c.ack("old-s")]);
    eq(c.messages.filter((m) => m.type === "hub.snapshot").map((m) => [m.activeTopicId, m.selectionVersion]), [["root", 0], [b.id, 2]]);
    eq(c.messages.some((m) => m.type === "hub.messages" && m.selectionVersion === 1), false);

    const rec = await openCli(fx, `?topic=${encodeURIComponent(b.id)}&selectionVersion=2`);
    mo(await rec.wait("hub.snapshot"), { activeTopicId: b.id, selectionVersion: 2 });

    const cA = await openCli(fx, `?topic=${a.id}`);
    const p1 = pauseSnap(hub, origFull);
    cA.send({ type: "state.sync", requestId: "del" });
    await p1.entered.promise;
    await appendUser(hub, a.conversationId, "mid-snap");
    await cA.wait("hub.messages", (m) => m.messages.some((i) => i.text === "mid-snap"));
    p1.resume.resolve();
    await cA.ack("del");
    mo(cA.messages.filter((m) => m.type === "hub.snapshot").at(-1), {
      activeTopicId: a.id, messages: expect.arrayContaining([expect.objectContaining({ text: "mid-snap" })]),
    });

    const p2 = pauseSnap(hub, origFull);
    cA.send({ type: "state.sync", requestId: "b-del" });
    await p2.entered.promise;
    await hub.deleteTopic(a.id);
    p2.resume.resolve();
    await cA.ack("b-del");
    mo(cA.messages.filter((m) => m.type === "hub.snapshot").at(-1), { activeTopicId: "root", messages: [] });

    const rest = await hub.createTopic("Rest");
    await hub.deleteTopic(rest.id);
    await hub.projects.restoreTopic(rest.id);
    const [both, resG] = [createGate(), createGate()];
    const origCards = hub.uiCards.snapshot.bind(hub.uiCards);
    let readers = 0;
    const cardSpy = vi.spyOn(hub.uiCards, "snapshot").mockImplementation(async (...args) => {
      if (args[0] === rest.conversationId) {
        if (++readers === 2) both.resolve();
        await resG.promise;
      }
      return origCards(...args);
    });
    const [w1, w2] = await Promise.all([openCli(fx, `?topic=${rest.id}`, false), openCli(fx, `?topic=${rest.id}`, false)]);
    await both.promise;
    resG.resolve();
    cardSpy.mockRestore();
    await Promise.all([w1.wait("hub.snapshot"), w2.wait("hub.snapshot")]);
    const pubSpy = vi.fn();
    registerCleanup(hub.subscribe({
      onTopicView: (id, msgs) => {
        if (id === rest.id && msgs.some((i) => i.text === "one-pub")) pubSpy();
      },
    }));
    await appendUser(hub, rest.conversationId, "one-pub");
    await Promise.all([w1, w2].map((cl) => cl.wait("hub.messages", (m) => m.messages.some((i) => i.text === "one-pub"))));
    expect(pubSpy).toHaveBeenCalledTimes(1);

    const mkT = (id: string, at: number): TicketRecord => ({
      id, commandId: id, title: id, role: "coder", goal: "t", scope: "t", status: "closed",
      envId: "local", workspaceDir: fx.stateDir, workerConversationId: at, runEpoch: 1, createdAt: at, updatedAt: at,
    });
    await commit(hub, async (tx) => Object.assign((await tx.doc(KuloStateDoc)).tickets, { first: mkT("first", 1), second: mkT("second", 2) }));
    const [mod, leg] = await Promise.all([openCli(fx, "?ticketDeltas=1"), openCli(fx)]);
    const snap0 = await mod.wait("hub.snapshot");
    await commit(hub, async (tx) => Object.assign((await tx.doc(KuloStateDoc)).tickets.first!, { title: "ordinary before marked private", updatedAt: 3 }));
    const [edit, full] = await Promise.all([
      mod.wait("hub.ticket_delta", (m) => m.upsert.some((t) => t.updatedAt === 3)),
      leg.wait("hub.tickets", (m) => m.tickets[0]?.updatedAt === 3),
    ]);
    const afterEdit = applyDelta(snap0.tickets, edit);
    eq([edit.previousRevision, afterEdit, afterEdit[1]], [snap0.ticketRevision, full.tickets, snap0.tickets[0]]);

    const mut = await hub.getBoardSnapshot();
    mut.tickets[0]!.title = "mut";
    mut.slots.max = -1;
    mo(hub.getCurrentTicketBoard(), { tickets: full.tickets, slots: full.slots });

    hub.connectionManager.rememberSecrets(["marked private"]);
    const red = hub.getCurrentTicketBoard();
    const priv = await mod.wait("hub.ticket_delta", (m) => m.previousRevision === edit.ticketRevision);
    no(JSON.stringify(priv), "marked private");
    eq(applyDelta(afterEdit, priv), red.tickets);

    await commit(hub, async (tx) => delete (await tx.doc(KuloStateDoc)).tickets.first);
    const rem = await mod.wait("hub.ticket_delta", (m) => m.removed.includes("first"));
    mod.send({ type: "state.sync", requestId: "b-sync" });
    const synced = await mod.wait("hub.snapshot", (m) => m.ticketRevision === rem.ticketRevision);
    eq(applyDelta(red.tickets, rem), synced.tickets);

    const phrase = "priv phrase";
    const origRed = hub.connectionManager.redact.bind(hub.connectionManager);
    vi.spyOn(hub.connectionManager, "redact").mockImplementation((txt) => {
      if (txt === "reg phrase") hub.connectionManager.rememberSecrets([phrase]);
      return origRed(txt);
    });
    await commit(hub, async (tx) => Object.assign((await tx.doc(KuloStateDoc)).tickets, { echo: { ...mkT("echo", 4), title: phrase }, register: { ...mkT("register", 5), title: "reg phrase" } }));
    const [comb, legC] = await Promise.all([
      mod.wait("hub.ticket_delta", (m) => m.upsert.some((t) => t.id === "register")),
      leg.wait("hub.tickets", (m) => m.tickets.some((t) => t.id === "register")),
    ]);
    no(JSON.stringify(comb), phrase);
    eq(applyDelta(synced.tickets, comb), legC.tickets);
    eq([mod.messages.some((m) => m.type === "hub.tickets"), leg.messages.some((m) => m.type === "hub.ticket_delta")],
      [false, false]);
  });

  it("attributes WS errors, deduplicates steer/close, handles human-stopped close & HTTP/WS security", async () => {
    let wCalls = 0;
    const stopGate = createGate();
    const fx = await openHub({
      orchestrator: () => "ok",
    });
    const { hub } = fx;
    const member = await saveFixtureMember(hub);
    installMockExternalWorker(hub, {
      confirmSelectedModel: true,
      onRun: async (x) => {
        wCalls += 1;
        if (wCalls === 1) {
          await x.callHubTool(hub, "kulo_task_report", { state: "blocked", summary: "p", question: "8080/9090?" });
          x.finish("completed");
          return;
        }
        if (x.req.taskId === "T-0002") {
          await stopGate.promise;
          return;
        }
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "8080" });
        x.finish("completed");
      },
      onCancel: () => stopGate.resolve(),
    });
    const topicA = await hub.createTopic("A");
    const c = await openCli(fx);

    c.send({ type: "chat.send", topicId: topicA.id, content: "b", requestId: "bad-a", attachments: [{ id: "att_m", name: "m.png", mimeType: "image/png", size: 10, kind: "image", url: "/api/uploads/att_m" }] });
    mo(await c.err("bad-a"), { action: "chat.send", topicId: topicA.id });
    c.send({ type: "ticket.inspect", ticketId: "T-9999", requestId: "miss-t" });
    const inspErr = await c.err("miss-t");
    mo(inspErr, { action: "ticket.inspect", ticketId: "T-9999" });
    has(inspErr.message, "T-9999");

    const t = await hub.dispatchTicket({ commandId: "dp", title: "P", goal: "g", scope: fx.localEnvRoot, memberId: member.id });
    await c.wait("hub.tickets", (m) => m.tickets.some((x) => x.id === t.id && x.status === "waiting" && x.waiting?.reason === "coordinator"));
    const pausedEp = (await tk(hub, t.id)).runEpoch;

    c.send({ type: "ticket.steer", ticketId: t.id, text: "8080", commandId: "st-1" });
    mo(await c.cAck("st-1"), { action: "ticket.steer", ticketId: t.id });
    await c.wait("hub.tickets", (m) => m.tickets.some((x) => x.id === t.id && x.status === "ready"));
    const readyEp = (await tk(hub, t.id)).runEpoch;
    eq(readyEp, pausedEp + 1);

    c.send({ type: "ticket.steer", ticketId: t.id, text: "8080", commandId: "st-1" });
    await c.cAck("st-1", true);
    eq([(await tk(hub, t.id)).runEpoch, wCalls], [readyEp, 2]);

    const clMsg = { type: "ticket.close" as const, ticketId: t.id, kind: "obsolete" as const, reason: "ok", commandId: "cl-1" };
    c.send(clMsg);
    await c.cAck("cl-1");
    c.send(clMsg);
    await c.cAck("cl-1", true);

    c.send({ type: "ticket.steer", ticketId: t.id, text: "late", commandId: "after-cl" });
    mo(await c.cErr("after-cl"), { code: "ticket_stopped", action: "ticket.steer" });
    eq(await hub.hasProcessedCommand("after-cl"), false);

    const t2 = await hub.dispatchTicket({ commandId: "ds", title: "S", goal: "g", scope: fx.localEnvRoot, memberId: member.id });
    await waitFor(async () => (await tk(hub, t2.id)).status === "running");
    await hub.stopTicket(t2.id, "manual");
    await expect(hub.closeTicket({ ticketId: t2.id, commandId: "ai-cl", originConversationId: 1, kind: "obsolete", reason: "AI" }))
      .rejects.toThrow("human-stopped; cannot overwrite as closed.");
    c.send({ type: "ticket.close", ticketId: t2.id, kind: "obsolete", reason: "r1", commandId: "ui-cl-1" });
    await c.cAck("ui-cl-1");
    mo(await tk(hub, t2.id), { status: "closed", stoppedReason: "manual", closure: { reason: "r1" } });
    c.send({ type: "ticket.close", ticketId: t2.id, kind: "obsolete", reason: "r2", commandId: "ui-cl-2" });
    await c.cAck("ui-cl-2");
    eq((await tk(hub, t2.id)).closure?.reason, "r1");

    const [emptyWeb, popWeb] = [useTempDir(), useTempDir()];
    writeTree(popWeb, { "index.html": '<!doctype html><div id="root"></div>', "favicon-32.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]) });

    const missSrv = await startKuloHubServer(hub, { port: 0, webDistDir: emptyWeb });
    registerCleanup(() => missSrv.close());
    const res = await fetch(`${missSrv.url}/`);
    eq([res.status, res.headers.get("referrer-policy"), res.headers.get("x-content-type-options")],
      [503, "no-referrer", "nosniff"]);
    no(await res.text(), "<script>");

    const popSrv = await startKuloHubServer(hub, { port: 0, webDistDir: popWeb });
    registerCleanup(() => popSrv.close());
    const r0 = await fetch(`${popSrv.url}/`);
    eq([r0.status, r0.headers.get("referrer-policy"), r0.headers.get("x-content-type-options")], [200, "no-referrer", "nosniff"]);
    const fav = await fetch(`${popSrv.url}/favicon.ico`);
    eq([fav.status, fav.headers.get("content-type")], [200, "image/png"]);
    eq(await wsUpgradeStatus(withHubTestAuth(popSrv.clientWsUrl), { Origin: "https://evil.example" }), 401);
    eq(await wsUpgradeStatus(withHubTestAuth(popSrv.clientWsUrl), { Origin: popSrv.url }), 101);
  });
});

describe("Durable Chat Interjections & Response Ownership", () => {
  it("projects busy receipts, steers at tool bounds, preserves paused & keeps workers alive", async () => {
    const proj = qEntries({
      conversation: { id: 1 },
      docs: {
        "pi.live": {},
        "pi.inbox": {
          items: [
            { id: 1, mode: "steer", content: "private-prompt", entry: { kind: "kulo.user", data: { kuloContentVersion: 1, text: "visible", attachments: [], requestId: "one", createdAt: 123 } } },
            { id: 2, mode: "steer", content: "internal" },
            { id: 3, mode: "steer", content: "voice-private", entry: { kind: "kulo.voice.delegation", data: {} } },
            { id: 4, mode: "write", entry: { kind: "kulo.user", data: { kuloContentVersion: 1, text: "write", attachments: [] } } },
          ],
        },
      },
    } as never);
    eq([proj.entries.length, proj.deliveries.get(-1)], [1, { delivery: "paused", submissionId: 1 }]);
    no(JSON.stringify(proj.entries), "private");

    const [g1, entered] = [createGate(), createGate()];
    let calls = 0;
    const seen: TranscriptContext[] = [];
    const fx = await openHub({
      enableLocalEnv: false,
      respond: async (req, call) => {
        if (!isOrchestratorContext(req)) return "T";
        seen.push(req);
        if (++calls === 1) {
          entered.resolve();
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
    mo(ack2, { delivery: "queued", submissionId: expect.any(Number) });
    expect(ack3.submissionId).toBeGreaterThan(ack2.submissionId!);

    await expect(fx.hub.sendUserMessage("forb", { requestId: "forb", attachments: [other], principalId: "local" })).rejects.toMatchObject({ code: "attachment_forbidden" });
    await fx.hub.sendUserMessage(`safe ${hidden}`, { requestId: "att-own", attachments: [own], principalId: "local" });
    await fx.hub.rootConversation.submit({
      type: "input", content: "model-only", whenBusy: "steer", requestId: "att-forged",
      entry: { kind: "kulo.user", data: { kuloContentVersion: 1, text: "forged", attachments: [other], requestId: "att-forged", createdAt: Date.now() } as never },
    }, ctx);

    const viewQ = await rootV(fx.hub);
    const rec2 = viewQ.messages.find((m) => m.requestId === "second")!;
    mo(rec2, { id: -ack2.submissionId!, submissionId: ack2.submissionId, delivery: "queued" });
    eq(viewQ.messages.find((m) => m.requestId === "att-own")?.attachments, [expect.objectContaining({ id: own.id })]);
    expect(viewQ.messages.find((m) => m.requestId === "att-forged")?.parts).toContainEqual(expect.objectContaining({ type: "markdown", text: "附件不可用" }));
    no(JSON.stringify(viewQ.messages), hidden);

    await c.close();
    const c2 = await openCli(fx);
    has((await c2.wait("hub.snapshot")).messages.filter((m) => m.delivery === "queued").map((m) => m.requestId), "second");
    c2.send({ type: "chat.send", topicId: "root", content: "second", requestId: "second" });
    mo(await c2.ack("second"), { deduplicated: true, submissionId: ack2.submissionId, delivery: "queued" });

    g1.resolve();
    await waitFor(async () => !(await rootV(fx.hub)).live.busy, 7_000);
    has(JSON.stringify(seen[1]?.messages), "second");
    const finalU = (await rootV(fx.hub)).messages.filter((m) => m.role === "user");
    expect(finalU.find(m => m.requestId === "second")?.submissionId).toBe(ack2.submissionId);
    eq([finalU.every((m) => m.id > 0 && m.delivery === undefined), finalU.find((m) => m.requestId === "second")?.createdAt],
      [true, rec2.createdAt]);
    await fx.close();

    const [hold, hit] = [createGate(), createGate()];
    let stopCalls = 0;
    const fx2 = await openHub({
      enableLocalEnv: false,
      respond: async (req, call) => {
        if (!isOrchestratorContext(req)) return "T";
        stopCalls += 1;
        hit.resolve();
        await waitGate(hold.promise, call.options?.signal);
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    });
    await fx2.hub.sendUserMessage("start", { requestId: "start" });
    await hit.promise;
    const [prep, admit, ded, chk] = [createGate(), createGate(), createGate(), createGate()];
    const origProc = fx2.hub.connectionManager.processText.bind(fx2.hub.connectionManager);
    vi.spyOn(fx2.hub.connectionManager, "processText").mockImplementation(async (t, o) => {
      if (t === "keep-this") {
        prep.resolve();
        await admit.promise;
      }
      return origProc(t, o);
    });
    const cs = await openCli(fx2);
    const origDeliv = fx2.hub.deliverClientMessage.bind(fx2.hub);
    vi.spyOn(fx2.hub, "deliverClientMessage").mockImplementation(async (m, ...rest) => {
      if (m.type !== "chat.send" || m.requestId !== "kept") return origDeliv(m, ...rest);
      chk.resolve();
      const r = await origDeliv(m, ...rest);
      await ded.promise;
      return r;
    });
    cs.send({ type: "chat.send", topicId: "root", content: "keep-this", requestId: "kept" });
    await Promise.all([prep.promise, chk.promise]);
    cs.send({ type: "chat.abort", topicId: "root", requestId: "stop-kept" });
    admit.resolve();
    await cs.ack("stop-kept");
    ded.resolve();
    const keptAck = await cs.ack("kept");
    expect(keptAck.deduplicated).toBeUndefined();
    await waitFor(async () => (await findReq(fx2.hub, "kept"))?.delivery === "paused");
    eq(stopCalls, 1);

    const mkAuto = (content: string, requestId: string, kind: string, data: Record<string, unknown>) =>
      ({ type: "input" as const, content, requestId, whenBusy: "followUp" as const, entry: { kind, data } });
    const autoDrafts = [
      mkAuto("def-res", "a-res", WorkerRelayEntry.kind, { ticketId: "T-1", title: "r", role: "coder", state: "ready", summary: "ok", deliverable: null, question: null }),
      mkAuto("def-blk", "a-blk", WorkerRelayEntry.kind, { ticketId: "T-2", title: "b", role: "coder", state: "blocked", summary: "q", deliverable: null, question: "q" }),
      mkAuto("def-prm", "a-prm", CoordinatorEventEntry.kind, { eventKind: "host_action_request", requestId: "cfm-1", ticketId: "T-3", createdAt: Date.now() }),
      mkAuto("def-rec", "a-rec", WorkerRecoveryEntry.kind, { ticketId: "T-4", rootTicketId: "T-4", startedAt: Date.now(), attempt: 1, runEpoch: 1 }),
    ];
    for (const d of [...autoDrafts, autoDrafts[0]!]) await commit(fx2.hub, (tx) => subAuto(tx, fx2.hub.rootConversation, d as never));
    expect((await snap(fx2.hub, KuloStateDoc))?.pausedChats?.[String(fx2.hub.rootConversation.id)]).toHaveLength(4);
    await fx2.close();

    const rCtxs: TranscriptContext[] = [];
    const fx2R = await openHub({ stateDir: fx2.stateDir, enableLocalEnv: false, respond: (req) => (rCtxs.push(req), "resumed") });
    mo(await findReq(fx2R.hub, "kept"), { delivery: "paused", submissionId: keptAck.submissionId });
    eq(await fx2R.hub.retryTurn("root", "res-k"), { retried: true });
    await waitFor(async () => !(await rootV(fx2R.hub)).live.busy && rCtxs.some((x) => JSON.stringify(x.messages).includes("def-rec")), 7_000);
    eq((await snap(fx2R.hub, KuloStateDoc))?.pausedChats?.[String(fx2R.hub.rootConversation.id)], undefined);
    const before = rCtxs.length;
    eq(await fx2R.hub.retryTurn("root", "res-k"), { retried: true });
    expect(rCtxs).toHaveLength(before);
    await fx2R.close();

    const [fg, wk] = [createGate(), createGate()];
    let [rCalls, wStart, wAb, wDone] = [0, false, false, false];
    let memberId: string;
    const bgCtxs: TranscriptContext[] = [];
    const goal = "核算两批货物的总数，第一批 2 件，第二批 3 件。";
    const finding = "成员检查明细，2 件加 3 件，共 5 件。";
    const fx3 = await openHub({
      enableLocalEnv: true,
      worker: assignmentWorker(() => memberId, goal, "已检查"),
      orchestrator: async (req, call) => {
        bgCtxs.push(req);
        if (++rCalls === 1) return toolTurn("kulo_dispatch", { command_id: "bg-stop", title: "后台核算", inline_wait_ms: 0 });
        if (rCalls === 2) await waitGate(fg.promise, call.options?.signal);
        const ab = Boolean(call.options?.signal?.aborted);
        return fauxAssistantMessage(ab ? "" : "done", { stopReason: ab ? "aborted" : "stop" });
      },
    });
    memberId = (await saveFixtureMember(fx3.hub, "Engineer", "codex")).id;
    installMockExternalWorker(fx3.hub, {
      confirmSelectedModel: true,
      onRun: async (x) => {
        wStart = true;
        await wk.promise;
        if (!wAb) {
          await x.callHubTool(fx3.hub, "kulo_task_report", { state: "ready", summary: finding });
          wDone = true;
          x.finish("completed");
        }
      },
      onCancel: () => {
        if (!wDone) wAb = true;
      },
    });
    registerCleanup(() => { wk.resolve(); fg.resolve(); });
    const jobs = async () => Object.values((await fx3.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets);
    await fx3.hub.sendUserMessage("请让 Engineer 在后台" + goal, { requestId: "bg-s" });
    await waitFor(async () => wStart && rCalls === 2 && (await jobs()).some(t => t.waiting?.reason === "members"), 8_000);
    const initial = await jobs();
    expect(initial).toHaveLength(2);
    const root = initial.find(t => t.executionRoute?.kind === "own")!;
    const child = initial.find(t => t.executionRoute?.kind === "assignment")!;
    expect(root.memberExecution).toMatchObject({ memberId: "kulo", mode: "self" });
    expect(child).toMatchObject({ memberExecution: { memberId, mode: "delegated" }, executionRoute: { parentId: root.id } });
    eq((await fx3.hub.getBoardSnapshot(ctx, Number(fx3.hub.rootConversation.id))).tickets.map(t => t.id), [root.id]);
    await fx3.hub.sendUserMessage("keep-sup", { requestId: "bg-k" });
    await fx3.hub.abortForegroundTurn("root");
    eq([(await jobs()).find(t => t.id === child.id)?.status, wAb], ["running", false]);
    wk.resolve();
    await waitFor(async () => (await jobs()).find(t => t.id === root.id)?.status === "ready", {
      timeoutMs: 7_000,
      diagnose: async () => ({ wAb, wDone, rCalls, tickets: (await jobs()).map(t => ({
        id: t.id, epoch: t.runEpoch, status: t.status, waiting: t.waiting, route: t.executionRoute,
        relay: t.finalRelay?.state, summary: t.latestReport?.summary, verification: t.verification?.verdict,
      })) }),
    });
    const completed = (await jobs()).find(t => t.id === child.id)!;
    expect(completed).toMatchObject({ status: "ready", executionRoute: { accepted: { runEpoch: child.runEpoch } } });
    expect(completed.finalRelay).toBeUndefined();
    eq(wAb, false);
    await waitFor(async () => (await findReq(fx3.hub, "bg-k"))?.delivery === "paused");
    await fx3.hub.sendUserMessage("change", { requestId: "bg-r" });
    await waitFor(async () => !(await rootV(fx3.hub)).live.busy && !(await findReq(fx3.hub, "bg-k"))?.delivery);
    eq(bgCtxs.some((x) => JSON.stringify(x.messages).includes("[KULO_WORKER_RELAY]")), true);
    expect(JSON.stringify(bgCtxs)).not.toContain(finding);
  });

  it("tracks response ownership across tools, publications, continuations, recovery & windows", async () => {
    const ent = (id: number, kind: string, extra: Record<string, unknown> = {}): EntryRecord => ({ id, conversationId: 1, kind, ...extra }) as unknown as EntryRecord;
    const inp = (id: number, kind = "kulo.user") =>
      ent(id, kind, { data: { text: "Private input", attachments: [] } });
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
    const res = (id: number, toolCallId: string) =>
      ent(id, "pi.tool-result", { model: [{ role: "toolResult", toolCallId, toolName: "kulo_dispatch", content: [] }] });
    const PA = [{ id: "p", name: "kulo_publish_asset" }];

    const r1 = rc([inp(1), asst(2, [{ id: "d", name: "kulo_dispatch" }]), res(3, "d"), res(4, "unk"), asst(5), inp(6), res(7, "d"), asst(8)]).responseIds;
    eq([r1.get(3), r1.get(5), r1.has(4), r1.has(7), r1.get(8)], [1, 1, false, false, 6]);
    const r2 = rc([inp(1), asst(2, [{ id: "ph", name: "kulo_publish_asset" }]), pub(3, legP("ph")), asst(5)]);
    eq([[...r2.responseIds], r2.currentResponseId], [[[2, 1], [3, 1], [5, 1]], undefined]);
    const r3 = rc([
      inp(1), asst(2, [{ id: "c", name: "kulo_ui_show" }]),
      pub(3, "c:ui", { conversationId: 1, callId: "c" }), pub(4, "un", { conversationId: 1, callId: "miss" }),
      pub(5, "for", { conversationId: 9, callId: "c" }), asst(6),
    ]).responseIds;
    eq([r3.get(3), r3.has(4), r3.has(5)], [1, false, false]);
    const r4 = rc([inp(1), asst(2, PA), pub(3, "media-notice:done"), pub(4, legP("unrel")), asst(5)]).responseIds;
    eq([r4.has(3), r4.has(4), r4.get(5)], [false, false, 1]);

    for (const kind of ["kulo.user", "pi.user", "kulo.worker_relay", "kulo.worker_watchdog", "kulo.media_relay", "kulo.coordinator_event", "kulo.voice.delegation"]) {
      const ids = rc([inp(1), asst(2, PA), inp(3, kind), pub(4, legP("p")), asst(5)]).responseIds;
      eq([ids.has(4), ids.get(2), ids.get(5)], [false, 1, 3], kind);
    }
    const rRec = rc([inp(1), inp(2, "kulo.worker_recovery"), asst(3), inp(4), asst(5)]).responseIds;
    eq([rRec.has(3), rRec.get(5)], [false, 4]);
    for (const reason of ["stop", "length", "error", "aborted"]) {
      const ids = rc([inp(1), asst(2, [], reason), asst(3, PA), pub(4, legP("p")), asst(5)]).responseIds;
      eq([...ids], [[2, 1], [3, 3], [4, 3], [5, 3]], reason);
    }
    eq([rc([inp(1), asst(2, PA), pub(3, legP("p"))]).currentResponseId, rc([inp(1), asst(2, PA), inp(4)]).currentResponseId],
      [1, 4]);

    const hist = new SearchEvidenceHistory();
    hist.projectionEntries([inp(1), asst(2, PA)]);
    const proj = hist.projectionEntries([pub(3, legP("p")), asst(4)]);
    expect(JSON.stringify(proj.slice(0, 2))).not.toMatch(/Private (?:input|answer|thought|argument)/);
    eq(rc(proj).responseIds.get(3), 1);

    const hCont = new SearchEvidenceHistory();
    hCont.projectionEntries([inp(1), asst(2), asst(3, PA)]);
    eq(rc(hCont.projectionEntries([pub(4, legP("p")), asst(5)])).responseIds.get(5), 3);
    for (const kind of ["kulo.worker_watchdog", "kulo.coordinator_event", "kulo.voice.delegation", "kulo.worker_recovery"]) {
      const hb = new SearchEvidenceHistory();
      hb.projectionEntries([inp(1), inp(2, kind)]);
      eq(rc(hb.projectionEntries([asst(3)])).responseIds.get(3), kind === "kulo.worker_recovery" ? undefined : 2, kind);
    }
    const entFn = vi.fn().mockResolvedValue({ items: [asst(12, PA), inp(10, "kulo.worker_relay"), inp(1)], next: "older" });
    const pref = await loadPref({ entries: entFn } as unknown as Pick<Conversation, "entries">, pub(13, legP("p")), ctx);
    eq(pref.map((v) => Number(v.id)), [1, 10, 12]);
    const restH = new SearchEvidenceHistory();
    restH.remember(pref);
    eq([rc(restH.projectionEntries([pub(13, legP("p")), asst(14)])).responseIds.get(14), entFn.mock.calls.length], [10, 1]);
  });

  it("does not raise false 409 or true hasProcessedCommand for Object.prototype keys", async () => {
    const fx = await openHub({ enableLocalEnv: false });
    const coord = new HubDeliveryCoordinator(fx.hub.harness);
    try {
      for (const protoKey of ["toString", "constructor", "valueOf", "__proto__"]) {
        eq(ownRecordValue({}, protoKey), undefined);
        eq(await fx.hub.hasProcessedCommand(protoKey), false);
        const ran = await coord.withDelivery(
          delIntent({ type: "ticket.stop", ticketId: "T-NONE", commandId: protoKey }),
          ctx,
          async () => "admitted",
          async () => "replayed",
        );
        eq(ran, "admitted");
        const msg = chat(protoKey, `msg-${protoKey}`);
        const res = await deliv(fx.hub, msg);
        eq(Boolean(res.deduplicated), false);
        await expDedup(fx.hub, msg);
      }
      eq(await fx.hub.hasProcessedCommand("hasOwnProperty"), false);
      await commit(fx.hub, async (tx) => {
        const st = await tx.doc(KuloStateDoc);
        recCmd(st, "hasOwnProperty", "T-PROTO", "stop");
      });
      eq(await fx.hub.hasProcessedCommand("hasOwnProperty"), true);
      await expect(
        coord.withDelivery(
          delIntent({ type: "ticket.stop", ticketId: "T-PROTO", commandId: "hasOwnProperty" }),
          ctx,
          async () => "admitted",
          async () => "replayed",
        ),
      ).rejects.toMatchObject({ code: "request_intent_conflict", status: 409 });
    } finally {
      await coord.close();
    }
  });
});
