import path from "node:path";
import { describe, expect, it } from "vitest";
import * as kernel from "acp-kernel";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  Harness, MemoryStorage, UserEntry, createRegistry, defineExtension, defineTask,
  type Conversation, type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  isMacOsSensitiveBundleId, isSensitiveNotificationPayload,
  type ChatDisplayItem, type LiveStreamState, type TicketRecord, type UiCardSnapshot,
} from "@kulo/protocol";
import { ActionConfirmationsDoc } from "../packages/hub/src/action-confirmations.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-doc.js";
import { ContextBlocksEntry, ContextCompactionDoc, createContextCompactionController, validateBillionKernel } from "../packages/hub/src/context-compaction.js";
import { abortConversationSafely } from "../packages/hub/src/conversation-abort.js";
import { MediaNoticesDoc } from "../packages/hub/src/hub-media-delivery.js";
import { KuloMediaJobsDoc } from "../packages/hub/src/media-jobs.js";
import { parseFlushExtraction } from "../packages/hub/src/memory-flush-extract.js";
import { createTopicNotificationBaseline, detectMainSessionNotification } from "../packages/hub/src/session-notifications.js";
import { KuloStateDoc, isActiveRootConversation, resolveActiveRootConversationId } from "../packages/hub/src/state.js";
import {
  KuloWorkingMemoryDoc, bucketIdForScope, commitWorkingMemory,
  computeMemoryFingerprint, formatLocalDate, upsertWorkingMemoryRecord,
} from "../packages/hub/src/working-memory.js";
import { rehomeRootWorkingMemoryOnArchive } from "../packages/hub/src/working-memory-archive.js";
import { mergeChatSubmissions, reconcileSubmissions, type PendingSubmissionBackup } from "../packages/web/src/features/chat/chat-submissions.js";
import { consumedOutboxReceipts } from "../packages/web/src/features/chat/outbox-submissions.js";
import type { ReliableOutboxRecord } from "../packages/web/src/features/chat/reliable-outbox.js";
import { evaluateTopicConversationFrame } from "../packages/web/src/features/shell/root-rotation.js";
import { createHubFixture, textTurn, type HubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

async function archiveHub(replies: string[], opts: { stateDir?: string; http?: boolean } = {}) {
  let idx = 0;
  const f = await createHubFixture({
    prefix: "kulo-arch-", http: opts.http,
    config: opts.stateDir ? { stateDir: opts.stateDir } : undefined,
    respond: (req) => {
      const sys = req.messages.filter((m) => m.role === "system").map((m) => JSON.stringify(m)).join("\n");
      if (sys.includes("working-memory ledger entries")) return textTurn('{"items":[]}');
      return textTurn(replies[idx++] ?? `r#${idx}`);
    },
  });
  const sendIdle = async (text: string) => {
    const settled = await (await f.hub.sendUserMessage(text)).wait(ctx);
    await f.hub.rootConversation.waitForIdle(ctx);
    return settled;
  };
  const expect409 = (expectedConversationId: number, code: string) =>
    expect(f.hub.archiveMainConversation({ expectedConversationId })).rejects.toMatchObject({ status: 409, code });
  return { ...f, sendIdle, expect409 };
}

const makeTicket = (partial: Partial<TicketRecord> & { id: string }): TicketRecord => ({
  commandId: `cmd:${partial.id}`, title: partial.id, goal: "g", scope: "s", role: "coder",
  envId: "local", workspaceDir: "/tmp/ws", status: "closed", runEpoch: 1, workerConversationId: 900,
  originConversationId: 1, originTopicId: "root", createdAt: 1000, updatedAt: 2000, ...partial,
}) as TicketRecord;

type WmSeed = {
  id: string; bucketId: string; category: "fact" | "decision" | "event";
  evidenceLevel: "user_decision" | "ticket_outcome"; summary: string;
  convId: number; projectId?: string; sourceRole?: "user" | "system_ticket";
};

function seedWm(hub: HubFixture["hub"], items: WmSeed[]) {
  const date = formatLocalDate(Date.now());
  return commitWorkingMemory(hub.harness, (x) => x, (doc) => {
    for (const it of items) {
      upsertWorkingMemoryRecord(doc, {
        id: it.id, bucketId: it.bucketId, category: it.category, evidenceLevel: it.evidenceLevel,
        status: "active", date, summary: it.summary, fingerprint: computeMemoryFingerprint(it.category, it.summary),
        provenance: {
          conversationId: it.convId, topicId: "root", entryId: 1,
          sourceRole: it.sourceRole ?? "user", ...(it.projectId ? { projectId: it.projectId } : {}),
        },
        createdAt: 10, updatedAt: 10,
      });
    }
  }, ctx);
}

const sleepTask = (name: string) =>
  defineTask<Record<string, never>, { phase: "wait" }, null>({
    name, version: 1, initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (_t, rt, c) => {
        await rt.commit(async () => ({ status: "sleeping", until: rt.now() + 60_000, checkpoint: { phase: "wait" } }), c);
      },
    },
    abort: async (_t, rt, c) => {
      await rt.commit(async () => ({ status: "terminal", outcome: { status: "aborted" } }), c);
    },
  });

describe("Main conversation Archive & Rotate", () => {
  it("rotates consecutively with replies, restart persistence, empty no-op, and startup finalize replay", async () => {
    const f = await archiveHub(["第一代回复", "第二代回复", "第三代回复"]);
    const conv1 = Number(f.hub.rootConversation.id);
    expect(await f.hub.archiveMainConversation({ expectedConversationId: conv1 }))
      .toEqual({ archived: false, reason: "empty_conversation", rootConversationId: conv1 });
    await f.sendIdle("第一代：ALPHA");
    const rot1 = await f.hub.archiveMainConversation({ expectedConversationId: conv1 });
    expect(rot1.archived).toBe(true);
    if (!rot1.archived) throw new Error("rot1");
    expect(rot1.archivedTopic).toMatchObject({ archived: true, archivedFromRoot: true, conversationId: conv1 });
    expect(rot1.rootConversationId).toBeGreaterThan(conv1);
    expect(Number(f.hub.rootConversation.id)).toBe(rot1.rootConversationId);

    expect((await f.sendIdle("第二代消息")).status).toBe("done");
    const view2 = await f.hub.getTopicView("root");
    expect(view2.conversationId).toBe(rot1.rootConversationId);
    expect(view2.messages.some((m) => m.role === "assistant" && m.text.includes("第二代回复"))).toBe(true);
    expect(view2.messages.some((m) => m.text.includes("ALPHA"))).toBe(false);

    const rot2 = await f.hub.archiveMainConversation({ expectedConversationId: rot1.rootConversationId });
    if (!rot2.archived) throw new Error("rot2");
    expect(rot2.archivedTopic.conversationId).toBe(rot1.rootConversationId);
    expect(rot2.rootConversationId).toBeGreaterThan(rot1.rootConversationId);
    expect((await f.sendIdle("第三代消息")).status).toBe("done");
    const gen3 = rot2.rootConversationId;
    await f.close();

    const re = await archiveHub(["重启回复"], { stateDir: f.stateDir });
    expect(Number(re.hub.rootConversation.id)).toBe(gen3);
    const snap = await re.hub.getFullClientSnapshot("root");
    expect(snap).toMatchObject({ activeTopicId: "root", activeConversationId: gen3 });
    expect(snap.messages.some((m) => m.text.includes("第三代消息"))).toBe(true);
    expect(snap.messages.some((m) => m.text.includes("ALPHA"))).toBe(false);
    const archived = snap.topics.filter((t) => t.archivedFromRoot);
    expect(archived).toHaveLength(2);
    expect(archived.every((t) => t.archived)).toBe(true);
    const st = await re.hub.harness.snapshot(KuloStateDoc, ctx);
    expect(resolveActiveRootConversationId(st)).toBe(gen3);
    expect(isActiveRootConversation(gen3, st)).toBe(true);
    expect(isActiveRootConversation(conv1, st)).toBe(false);

    const f2 = await archiveHub(["r1", "r2"]);
    const c1 = Number(f2.hub.rootConversation.id);
    await f2.sendIdle("旧主对话");
    await seedWm(f2.hub, [{ id: "wm-1", bucketId: "topic:root", category: "fact", evidenceLevel: "user_decision", summary: "旧事实", convId: c1 }]);
    const r = await f2.hub.archiveMainConversation({ expectedConversationId: c1 });
    if (!r.archived) throw new Error("arch");
    const c2 = r.rootConversationId;
    const archId = r.archivedTopic.id;
    await f2.sendIdle("旋转后的新消息");
    const inject = (hub: HubFixture["hub"], early: boolean) =>
      hub.harness.commit(async (tx) => {
        (await tx.doc(KuloStateDoc)).pendingMainArchiveFinalize = {
          oldConvId: c1, newConvId: c2, archivedTopicId: archId, tailEntryId: 2, createdAt: Date.now(),
          steps: { reconfiguredOld: early, watchedNew: early, rehomedWorkingMemory: false, dispatchedFlush: false, reboundBuiltinMemory: false },
        };
      }, ctx);
    await inject(f2.hub, false);
    await f2.close();
    const r1 = await archiveHub(["继续"], { stateDir: f2.stateDir });
    expect((await r1.hub.harness.snapshot(KuloStateDoc, ctx))?.pendingMainArchiveFinalize).toBeUndefined();
    const v = await r1.hub.getTopicView("root");
    expect(v.conversationId).toBe(c2);
    expect(v.messages.some((m) => m.text.includes("旋转后的新消息"))).toBe(true);
    expect((await r1.hub.harness.snapshot(KuloWorkingMemoryDoc, ctx))?.cursors?.[String(c2)]?.needsBaselineRefresh).toBeUndefined();
    await r1.hub.deleteTopic(archId, ctx);
    await inject(r1.hub, true);
    await r1.close();
    const r2 = await archiveHub([], { stateDir: f2.stateDir });
    expect((await r2.hub.harness.snapshot(KuloWorkingMemoryDoc, ctx))?.cursors?.[String(c1)]).toBeUndefined();
    expect((await r2.hub.harness.snapshot(KuloStateDoc, ctx))?.pendingMainArchiveFinalize).toBeUndefined();
  });

  it("enforces blockers, HTTP security, ticket migration, write-freeze, and clean restore", async () => {
    const f = await archiveHub(["回复一", "还原后回复"], { http: true });
    const conv1 = Number(f.hub.rootConversation.id);
    await f.sendIdle("归档前对话");
    await f.expect409(conv1 + 99, "root_conversation_changed");

    await f.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets["T-blk"] = makeTicket({ id: "T-blk", finalRelayPending: true, originConversationId: conv1 });
    }, ctx);
    await f.expect409(conv1, "blocking_tickets");
    await f.hub.harness.commit(async (tx) => {
      delete (await tx.doc(KuloStateDoc)).tickets["T-blk"]!.finalRelayPending;
      const conf = await tx.doc(ActionConfirmationsDoc);
      conf.byId ??= {};
      conf.byId["c1"] = {
        id: "c1", conversationId: conv1, kind: "host_action", fingerprint: "fp", status: "pending", actionMap: {}, createdAt: 1,
        payload: { kind: "host_action", envId: "local", envName: "local", summary: "t", commands: ["echo hi"] },
      };
    }, ctx);
    await f.expect409(conv1, "pending_confirmations");
    await f.hub.harness.commit(async (tx) => {
      delete (await tx.doc(ActionConfirmationsDoc)).byId?.["c1"];
      (await tx.doc(KuloMediaJobsDoc)).jobs["mj-1"] = {
        id: "mj-1", kind: "image", status: "running", capabilityId: "cap", modelId: "img", prompt: "cat", count: 1,
        source: { conversationId: conv1, topicId: "root" }, createdAt: 1, updatedAt: 1, fingerprint: "fp",
        connection: { id: "c1", adapter: "openai-image", name: "n", baseUrl: "https://example.test", origin: "https://example.test", revision: 1, hasCredential: true },
      } as never;
    }, ctx);
    await f.expect409(conv1, "pending_media_jobs");
    await f.hub.harness.commit(async (tx) => {
      delete (await tx.doc(KuloMediaJobsDoc)).jobs["mj-1"];
      (await tx.doc(MediaNoticesDoc)).pendingRelays = { [String(conv1)]: [{ eventKey: "ev-1", jobId: "mj-1", kind: "completed", queuedAt: 1 }] };
    }, ctx);
    await f.expect409(conv1, "pending_media_relays");
    await f.hub.harness.commit(async (tx) => {
      delete (await tx.doc(MediaNoticesDoc)).pendingRelays;
    }, ctx);

    f.hub.voiceCalls.taskUpdated("root", "T-blk", "done", "closed");
    expect(f.hub.voiceCalls.hasActiveOrPendingCallForTopic("root")).toBe(false);

    const api = f.api!;
    const origin = f.server!.url;
    expect((await api.post("/api/topics/root/archive", { expectedConversationId: conv1 }, { token: null, headers: { origin } })).status).toBe(401);
    const xOrg = await api.post("/api/topics/root/archive", { expectedConversationId: conv1 }, { headers: { origin: "https://evil.example" } });
    expect(xOrg.status).toBe(403);
    expect(xOrg.headers.get("cache-control")).toBe("no-store");
    expect((await api.post("/api/topics/root/archive", { expectedConversationId: conv1, extra: true }, { headers: { origin } })).status).toBe(400);

    const card = await f.hub.uiCards.show({
      title: "卡片",
      spec: { root: "b", elements: { b: { type: "Card", props: { title: "卡片" }, children: ["btn"] }, btn: { type: "Button", props: { label: "确认", actionId: "confirm" } } } },
      actions: [{ id: "confirm", label: "确认", kind: "submit" }],
    }, { conversationId: conv1, callId: "tc-1", actorRole: "router" });

    const ok = await api.post<{ archived: true; archivedTopic: { id: string }; rootConversationId: number }>(
      "/api/topics/root/archive", { expectedConversationId: conv1 }, { headers: { origin } },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.data.archived).toBe(true);
    const archId = ok.data.archivedTopic.id;
    expect((await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets["T-blk"]).toMatchObject({ originTopicId: archId, originConversationId: conv1 });

    const frozen = [
      () => f.hub.sendUserMessage("写归档", { topicId: archId }),
      () => f.hub.retryTurn(archId),
      () => f.hub.compactTopic(archId),
      () => f.hub.uiCards.submit({ cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, values: {}, commandId: "c-arch" }, { conversationId: conv1 }),
      () => f.hub.voiceCalls.create({ topicId: archId, principalId: "local", clientId: "c", commandId: "v1" }),
    ];
    for (const op of frozen) await expect(op()).rejects.toMatchObject({ status: 409, code: "topic_archived" });

    expect((await f.hub.patchTopic(archId, { archived: false })).archived).toBe(false);
    expect(Number(f.hub.rootConversation.id)).toBe(ok.data.rootConversationId);
    expect((await (await f.hub.sendUserMessage("还原发言", { topicId: archId })).wait(ctx)).status).toBe("done");
  });

  it("enforces CAS, Lost-ACK dedup, Web outbox, flush extraction, memory rehome, and safe abort", async () => {
    const f = await archiveHub(["旧代回复"]);
    const conv1 = Number(f.hub.rootConversation.id);
    const reqId = "req-lost-1";
    const send = { type: "chat.send" as const, topicId: "root", expectedConversationId: conv1, content: "断网消息", requestId: reqId };
    expect((await f.hub.deliverClientMessage(send)).conversationId).toBe(conv1);
    await f.hub.rootConversation.waitForIdle(ctx);
    const rot = await f.hub.archiveMainConversation({ expectedConversationId: conv1 });
    if (!rot.archived) throw new Error("arch");
    const conv2 = rot.rootConversationId;
    expect(await f.hub.deliverClientMessage(send)).toMatchObject({ deduplicated: true, conversationId: conv1 });
    for (const msg of [
      { type: "chat.send" as const, topicId: "root", expectedConversationId: conv1, content: "s", requestId: "r-s" },
      { type: "chat.abort" as const, topicId: "root", expectedConversationId: conv1, requestId: "a-s" },
      { type: "chat.retry" as const, topicId: "root", expectedConversationId: conv1, requestId: "t-s" },
    ]) await expect(f.hub.deliverClientMessage(msg)).rejects.toMatchObject({ status: 409, code: "root_conversation_rotated" });
    expect(await f.hub.getTopicView("root")).toMatchObject({ conversationId: conv2, messages: [] });

    const env = { type: "chat.send" as const, topicId: "root", expectedConversationId: conv1, content: "old", requestId: reqId, whenBusy: "steer" as const };
    const sub: PendingSubmissionBackup = {
      topicId: "root", draftKey: "topic:root", envelope: env, rawUserText: "old", draftAttachments: [],
      state: "accepted", localMessageId: -1, createdAt: 1000, conversationId: conv1,
    };
    expect(mergeChatSubmissions([], [sub], "root", conv2)).toHaveLength(0);
    expect(reconcileSubmissions([sub], [], "root", conv2)).toHaveLength(0);
    const rec: ReliableOutboxRecord = {
      id: reqId, scope: "s", sequence: 1, createdAt: 1000, envelope: env, state: "accepted", attempt: 1, nextAttemptAt: 0,
      ack: { topicId: "root", conversationId: conv1, submissionId: 10, delivery: "accepted" },
    };
    expect(consumedOutboxReceipts([rec], [], "root", conv2)).toEqual([reqId]);
    const evalF = (frameConversationId: number, activeConversationId: number) =>
      evaluateTopicConversationFrame({
        frameTopicId: "root", frameVersion: undefined, frameConversationId, activeTopicId: "root",
        activeConversationId, selectionVersion: 1, versionedSelections: true, changingTopic: false,
      });
    expect(evalF(conv2, conv2)).toEqual({ accept: true });
    expect(evalF(conv2, conv1)).toEqual({ accept: true, rotatedTo: conv2 });
    expect(evalF(conv1, conv2)).toEqual({ accept: false });

    const batch = [{ entryId: 1, role: "user" as const, text: "偏好简洁", timestamp: 1000, charOffset: 0, isPartial: false }];
    expect(parseFlushExtraction({ rawJson: "{truncated...", batch, conversationId: 1, topicId: "t1", redact: (x) => x })).toEqual({ ok: false, reason: "invalid_json" });
    expect(parseFlushExtraction({ rawJson: '{"items":[]}', batch, conversationId: 1, topicId: "t1", redact: (x) => x })).toEqual({ ok: true, records: [] });

    await seedWm(f.hub, [
      { id: "r-root", bucketId: "topic:root", category: "fact", evidenceLevel: "user_decision", summary: "局部记录", convId: conv2 },
      { id: "r-glob", bucketId: "global", category: "decision", evidenceLevel: "user_decision", summary: "全局中文", convId: conv2 },
      { id: "r-proj", bucketId: bucketIdForScope({ kind: "project", projectId: "proj-1" }), category: "event", evidenceLevel: "ticket_outcome", summary: "项目事件", convId: conv2, projectId: "proj-1", sourceRole: "system_ticket" },
    ]);
    await f.hub.memoryRuntime.builtinMemory.start(ctx);
    await f.hub.memoryRuntime.builtinMemory.store.retain({
      callerRole: "router", bank: "private", scopeKind: "topic", topicId: "root", conversationId: conv2,
      source: "flush", sourceId: "flush:rebind", evidenceLevel: "user_decision", category: "fact", content: "内置记忆条目", now: Date.now(),
    });
    await f.hub.harness.commit(async (tx) => {
      const bm = await tx.doc(BuiltinMemoryDoc);
      bm.pendingDeliveries["flush:pending"] = {
        sourceId: "flush:pending", bank: "private", scopeKind: "topic", topicId: "root", conversationId: conv2,
        source: "flush", evidenceLevel: "user_decision", category: "fact", content: "待落盘条目",
        clearEpoch: bm.clearTargetEpoch, engineEpoch: bm.engineEpoch, createdAt: Date.now(),
      };
    }, ctx);
    expect(await rehomeRootWorkingMemoryOnArchive({
      harness: f.hub.harness, redact: (x) => x, oldConvId: conv2, newConvId: 99,
      archivedTopicId: "topic-arch-1", tailEntryId: 5, archivedDeleted: false, context: ctx,
    })).toMatchObject({ movedRecords: 1, reboundRecords: 2 });
    const wm = await f.hub.harness.snapshot(KuloWorkingMemoryDoc, ctx);
    expect(wm?.buckets["topic:root"]).toBeUndefined();
    for (const key of ["topic:topic-arch-1", "global", "project:proj-1"] as const) {
      expect(wm?.buckets[key]?.[0]?.provenance.topicId).toBe("topic-arch-1");
    }
    expect(wm?.cursors?.[String(conv2)]?.pendingTargetMaxEntryId).toBe(5);
    expect(wm?.cursors?.["99"]?.needsBaselineRefresh).toBeUndefined();

    await f.hub.memoryRuntime.rebindArchivedRootConversation(conv2, "topic-arch-1", ctx);
    expect((await f.hub.harness.snapshot(BuiltinMemoryDoc, ctx))?.pendingDeliveries["flush:pending"]?.topicId).toBe("topic-arch-1");
    const recalled = await f.hub.memoryRuntime.builtinMemory.store.recall("内置记忆条目", {
      callerRole: "router", bank: "private", topicId: "topic-arch-1", limit: 5,
    });
    expect(recalled.some((x) => x.topicId === "topic-arch-1")).toBe(true);

    const prot = sleepTask("kulo.memory-service-operation");
    const ord = sleepTask("kulo.test-ordinary-bg");
    const reg = createRegistry();
    reg.install(defineExtension({ name: "test-safe-abort", tasks: [prot, ord] }));
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: reg }, ctx);
    registerCleanup(() => h.close(ctx));
    const rootC = await h.root(ctx);
    const ids = await h.commit(async (tx) => ({
      protId: await tx.createTask(prot, {}, { ownership: { kind: "conversation" }, conversationId: rootC.id, background: true }),
      ordId: await tx.createTask(ord, {}, { ownership: { kind: "conversation" }, conversationId: rootC.id, background: true }),
    }), ctx);
    await abortConversationSafely(h, rootC, ctx);
    const insp = await h.inspect(ctx);
    expect(insp.tasks.some((t) => t.record.id === ids.protId)).toBe(true);
    expect(insp.tasks.some((t) => t.record.id === ids.ordId)).toBe(false);
  });
});

describe("Billion Context compaction & main-session notifications", () => {
  const wire = (r: TranscriptContext) => JSON.stringify(r.messages);
  const isBC = (r: TranscriptContext) => wire(r).includes("You summarize historical conversation records");
  const isNat = (r: TranscriptContext) => wire(r).includes("You are a context summarization assistant");
  const errTurn = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });

  function sumReply(req: TranscriptContext) {
    const text = wire(req).includes("ORIGINAL=137") ? "保留 ORIGINAL=137。" : "保留目标与约束。";
    const m = fauxAssistantMessage([fauxText(text)]);
    m.usage = { input: 11, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    return m;
  }

  type CompOpts = {
    storage?: Storage; maxSourceChars?: number; reserveTokens?: number; automatic?: boolean;
    retry?: boolean; isActive?: () => boolean;
    respond?: (r: TranscriptContext, signal?: AbortSignal) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>;
  };

  async function compApp(opts: CompOpts = {}) {
    let harness!: Harness;
    const reqs: TranscriptContext[] = [];
    const provider = fauxProvider({ provider: "context-test", models: [{ id: "model", contextWindow: 2048, maxTokens: 512 }] });
    const models = createModels();
    models.setProvider(provider.provider);
    const used: number[] = [];
    const origSimple = models.completeSimple.bind(models);
    const metered = Object.assign(Object.create(Object.getPrototypeOf(models)), models, {
      completeSimple: async (...args: Parameters<typeof models.completeSimple>) => {
        const m = await origSimple(...args);
        used.push(m.usage.input);
        return m;
      },
    });
    provider.setResponses(Array.from({ length: 200 }, () => async (req, o) => {
      reqs.push(structuredClone(req));
      if (o?.signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
      return opts.respond ? opts.respond(req, o?.signal) : sumReply(req);
    }));
    const ctrl = createContextCompactionController({
      getHarness: () => harness,
      getKernel: async () => ({ version: "0.0.101", kernel: validateBillionKernel(kernel) }),
      getReserveTokens: () => opts.reserveTokens ?? 512,
      isActive: opts.isActive,
      maxSourceChars: opts.maxSourceChars ?? 512,
    });
    const reg = createRegistry();
    reg.install(ctrl.extension);
    harness = await Harness.open(opts.storage ?? new MemoryStorage(), {
      models: metered, registry: reg,
      settings: {
        retry: { enabled: opts.retry ?? false, maxRetries: 1, baseDelayMs: 1 },
        compaction: { enabled: opts.automatic ?? false, keepRecentTokens: 128, reserveTokens: opts.reserveTokens ?? 512, backgroundTokens: 0 },
      },
    }, ctx);
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, { agent: { model: { provider: "context-test", modelId: "model" }, thinkingLevel: "off", extensions: [ctrl.extension] } });
    return { harness, ctrl, conv, reqs, used };
  }

  async function seed(conv: Conversation, count = 8, chars = 220) {
    await conv.commit(async (tx) => {
      for (let i = 0; i < count; i++) {
        await tx.appendEntry(UserEntry, conv.id, {
          model: [{ role: "user", content: `${i === 0 ? "ORIGINAL=137 " : ""}段${i} ${"记录".repeat(chars / 2)}`, timestamp: i }],
        });
      }
    }, ctx);
  }

  async function compact(a: Awaited<ReturnType<typeof compApp>>) {
    const done = await a.harness.waitForTask(await a.conv.compact(undefined, ctx), ctx);
    expect(done.state.outcome.status).toBe("completed");
    if (done.state.outcome.status === "completed" && done.state.outcome.result.submissionId !== undefined) {
      expect((await (await a.harness.submission(done.state.outcome.result.submissionId, ctx))!.wait(ctx)).status).toBe("done");
    }
    await a.ctrl.reconcile(a.conv.id, ctx);
  }

  async function runBC(opts: CompOpts = {}, cfg: { count?: number; chars?: number; enabled?: boolean } = {}) {
    const a = await compApp(opts);
    await seed(a.conv, cfg.count, cfg.chars);
    if (cfg.enabled !== false) await a.ctrl.setEnabled(a.conv.id, true, ctx);
    await compact(a);
    return a;
  }

  it("handles native default, stop fence, T1/T2 blocks, edits, fallback, bounds, and retries", async () => {
    const def = await runBC({}, { enabled: false });
    expect(def.reqs).toHaveLength(1);
    expect(isBC(def.reqs[0]!)).toBe(false);
    expect((await def.conv.entries({}, 100, undefined, ctx)).items.filter((e) => e.kind === ContextBlocksEntry.kind)).toHaveLength(0);

    let active = true;
    const fen = await compApp({ isActive: () => active });
    await seed(fen.conv);
    await fen.ctrl.setEnabled(fen.conv.id, true);
    active = false;
    await compact(fen);
    expect(fen.reqs.every((r) => !isBC(r))).toBe(true);

    const a = await compApp();
    await seed(a.conv);
    const orig = await a.conv.entries({}, 100, undefined, ctx);
    await a.ctrl.setEnabled(a.conv.id, true, ctx);
    await compact(a);
    expect(a.reqs.length).toBeGreaterThan(2);
    expect(a.reqs.every(isBC)).toBe(true);
    const ents = await a.conv.entries({}, 100, undefined, ctx);
    const blocks = (ents.items.find((e) => e.kind === ContextBlocksEntry.kind)!.data as { blocks: kernel.CompressionBlock[] }).blocks;
    expect(blocks.some((b) => b.tier === 1)).toBe(true);
    expect(blocks.some((b) => b.tier === 2 && b.active)).toBe(true);
    const aCtx = await a.conv.context(ctx);
    expect(JSON.stringify(aCtx.messages)).toContain("ORIGINAL=137");
    expect(aCtx.head?.id).toBe((await a.ctrl.snapshot(a.conv.id))?.active?.checkpointEntryId);
    for (const e of orig.items) expect(ents.items.some((c) => c.id === e.id)).toBe(true);
    expect((await a.harness.usage(ctx)).models["context-test/model"]?.input).toBe(a.used.reduce((s, v) => s + v, 0));

    const prevN = a.reqs.length;
    await a.ctrl.setEnabled(a.conv.id, false);
    await seed(a.conv, 3);
    await compact(a);
    expect(a.reqs.slice(prevN).some(isBC)).toBe(false);
    expect(wire(a.reqs[prevN]!)).toContain("ORIGINAL=137");
    await (await a.conv.submit({ type: "input", content: "继续" }, ctx)).wait(ctx);
    expect((await a.ctrl.snapshot(a.conv.id))?.enabled).toBe(false);

    const ed = await compApp();
    await seed(ed.conv);
    const first = (await ed.conv.entries({ order: "ascending" }, 100, undefined, ctx)).items[0]!;
    await ed.conv.commit(async (tx) => {
      await tx.appendEntry(ed.conv.id, {
        kind: "test.edit",
        edits: [{ target: first.id, action: "replace", messages: [{ role: "user", content: "CORRECTED=208 " + "更正。".repeat(25), timestamp: 1 }] }],
      });
    }, ctx);
    await ed.ctrl.setEnabled(ed.conv.id, true);
    await compact(ed);
    expect(ed.reqs.some((r) => wire(r).includes("CORRECTED=208"))).toBe(true);
    expect(ed.reqs.every((r) => !wire(r).includes("ORIGINAL=137"))).toBe(true);
    expect((await ed.ctrl.snapshot(ed.conv.id))?.active).not.toBeNull();

    const fail = await runBC({ respond: (r) => (isBC(r) ? errTurn("summary provider unavailable") : sumReply(r)) });
    const fs = await fail.ctrl.snapshot(fail.conv.id);
    expect(fs?.lastError).toContain("summary provider unavailable");
    expect(Object.values(fs?.jobs ?? {})[0]?.status).toBe("failed");
    expect(fs?.active).toBeNull();
    expect(fail.reqs.filter(isBC)).toHaveLength(1);
    expect(fail.reqs.filter((r) => !isBC(r))).toHaveLength(1);

    const bnd = await runBC({ maxSourceChars: 256, reserveTokens: 256 }, { count: 40, chars: 300 });
    expect(bnd.reqs.length).toBeGreaterThan(20);
    for (const r of bnd.reqs) expect(wire(r).length).toBeLessThan(1400);
    expect((await bnd.ctrl.snapshot(bnd.conv.id))?.active?.blockCount).toBeGreaterThan(20);

    let tripped = false;
    const ret = await runBC({
      retry: true,
      respond: (r) => {
        if (isBC(r) && !tripped) {
          tripped = true;
          return errTurn("503 service unavailable");
        }
        return sumReply(r);
      },
    }, { count: 4 });
    expect(ret.reqs.every(isBC)).toBe(true);
    expect(ret.used.length).toBe(ret.reqs.length);
    expect((await ret.harness.usage(ctx)).models["context-test/model"]?.input).toBe(ret.used.reduce((s, v) => s + v, 0));
    expect((await ret.ctrl.snapshot(ret.conv.id))?.active).not.toBeNull();
  });

  it("handles threshold/overflow, drain stop, SQLite reopen persistence, and interrupted resume", async () => {
    const th = await compApp({ automatic: true, maxSourceChars: 512, reserveTokens: 512 });
    await seed(th.conv, 40, 300);
    await th.ctrl.setEnabled(th.conv.id, true);
    await (await th.conv.submit({ type: "input", content: "继续" }, ctx)).wait(ctx);
    expect((await th.conv.entries({}, 200, undefined, ctx)).items.filter((e) => e.kind === "pi.compaction").map((e) => e.data)).toContainEqual({ reason: "threshold" });
    expect(th.reqs.filter(isNat)).toHaveLength(0);

    let ov = false;
    const ovApp = await compApp({
      automatic: true, maxSourceChars: 1024,
      respond: (r) => {
        if (!isBC(r) && !ov) {
          ov = true;
          return errTurn("maximum context length exceeded");
        }
        return sumReply(r);
      },
    });
    await seed(ovApp.conv);
    await ovApp.ctrl.setEnabled(ovApp.conv.id, true);
    expect((await (await ovApp.conv.submit({ type: "input", content: "继续" }, ctx)).wait(ctx)).status).toBe("done");
    expect((await ovApp.conv.entries({}, 200, undefined, ctx)).items.filter((e) => e.kind === "pi.compaction").map((e) => e.data)).toContainEqual({ reason: "overflow" });
    expect(ovApp.reqs.filter(isNat)).toHaveLength(0);

    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const dr = await compApp({
      maxSourceChars: 4096,
      respond: async (r) => {
        if (isBC(r)) {
          started.resolve();
          await gate.promise;
        }
        return sumReply(r);
      },
    });
    await seed(dr.conv, 4);
    await dr.ctrl.setEnabled(dr.conv.id, true);
    const drTask = await dr.conv.compact(undefined, ctx);
    await started.promise;
    let stopped = false;
    const stopP = dr.ctrl.setEnabled(dr.conv.id, false).then(() => {
      stopped = true;
    });
    await new Promise<void>((r) => setImmediate(r));
    expect(stopped).toBe(false);
    gate.resolve();
    await stopP;
    expect((await dr.harness.waitForTask(drTask, ctx)).state.outcome.status).toBe("completed");
    expect(dr.reqs.every(isBC)).toBe(true);
    expect(JSON.stringify((await dr.conv.context(ctx)).messages)).toContain("ORIGINAL=137");

    const f1 = path.join(useTempDir("kulo-ctx-re-"), "kulo.sqlite");
    const s1 = await runBC({ storage: await openNodeSqliteStorage(f1) });
    const snap1 = await s1.ctrl.snapshot(s1.conv.id);
    await s1.harness.close(ctx);
    const s2 = await compApp({ storage: await openNodeSqliteStorage(f1) });
    expect(s2.conv.id).toBe(s1.conv.id);
    expect((await s2.ctrl.snapshot(s2.conv.id))?.active).toEqual(snap1?.active);
    expect(s2.reqs).toHaveLength(0);
    expect((await s2.harness.snapshot(ContextCompactionDoc, s2.conv.id, ctx))?.enabled).toBe(true);
    await s2.ctrl.setEnabled(s2.conv.id, false);
    await (await s2.conv.submit({ type: "input", content: "重启后" }, ctx)).wait(ctx);
    expect(wire(s2.reqs[0]!)).toContain("ORIGINAL=137");

    const f2 = path.join(useTempDir("kulo-ctx-intr-"), "kulo.sqlite");
    const waiting = Promise.withResolvers<void>();
    let calls = 0;
    const p1 = await compApp({
      storage: await openNodeSqliteStorage(f2),
      respond: async (r, sig) => {
        if (isBC(r) && ++calls === 2) {
          waiting.resolve();
          return new Promise((res) => {
            const done = () => res(fauxAssistantMessage("", { stopReason: "aborted" }));
            if (sig?.aborted) done();
            else sig?.addEventListener("abort", done, { once: true });
          });
        }
        return sumReply(r);
      },
    });
    await seed(p1.conv);
    await p1.ctrl.setEnabled(p1.conv.id, true);
    const intr = await p1.conv.compact(undefined, ctx);
    await waiting.promise;
    await seed(p1.conv, 3, 180);
    await p1.harness.close(ctx);
    const p2 = await compApp({ storage: await openNodeSqliteStorage(f2) });
    const done = await p2.harness.waitForTask(intr, ctx);
    expect(done.state.outcome.status).toBe("completed");
    if (done.state.outcome.status === "completed" && done.state.outcome.result.submissionId !== undefined) {
      await (await p2.harness.submission(done.state.outcome.result.submissionId, ctx))!.wait(ctx);
    }
    await p2.ctrl.reconcile(p2.conv.id);
    expect((await p2.ctrl.snapshot(p2.conv.id))?.active?.epoch).toBeGreaterThan(1);
    expect(p2.reqs.filter((r) => isBC(r) && wire(r).includes("entry-2.message-0.part-0"))).toHaveLength(0);
    expect(JSON.stringify((await p2.conv.context(ctx)).messages)).toContain("ORIGINAL=137");
  });

  it("detects main-session notifications, redacts secrets, deduplicates failures, and filters Kulo bundle IDs", () => {
    const idle: LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
    const busy: LiveStreamState = { busy: true, activeTools: [], queuedCount: 0 };
    const asst = (id: number, text: string, extra: Partial<ChatDisplayItem> = {}): ChatDisplayItem => ({ id, role: "assistant", text, ...extra });
    const disp = (id: number, responseId: number, ticketId = "T-1"): ChatDisplayItem => ({
      id, role: "dispatch", text: "修复登录", responseId, dispatch: { actionLabel: "派发任务", ticketId, title: "修复登录" },
    });
    const card = (cardId: string, title: string): UiCardSnapshot => ({
      cardId, schemaVersion: 1, catalogVersion: 3, title, status: "ready", revision: 1,
      spec: { root: "root", elements: { root: { type: "Card", props: { title } } } },
      actions: [{ id: "confirm", label: "确认", kind: "submit" }], committedState: {}, originConversationId: 1,
    });
    const det = (
      previous: ReturnType<typeof createTopicNotificationBaseline>,
      messages: ChatDisplayItem[],
      extra: Partial<Parameters<typeof detectMainSessionNotification>[0]> = {},
    ) => detectMainSessionNotification({ topicId: "root", previous, messages, live: idle, ...extra });

    const init = [asst(10, "历史回复", { responseId: 1 })];
    const same = det(createTopicNotificationBaseline(init, idle), init);
    expect(same.event).toBeNull();
    const stream = det(same.next, [...init, asst(12, "整理…", { responseId: 2 })], { live: busy });
    expect(stream.event).toBeNull();
    const done = det(stream.next, [...init, asst(12, "全部修改已完成。", { responseId: 2 })], { now: 1234, createId: () => "e1" });
    expect(done.event).toEqual({ id: "e1", kind: "reply_completed", topicId: "root", summary: "全部修改已完成。", createdAt: 1234 });

    const base = createTopicNotificationBaseline([], idle);
    const mdM = [asst(10, "好的，**MacMini** 这边的实测也全部通过了：\n\n- `bilibili.com`\n- 密钥 sk-secret-999", { responseId: 10 })];
    const md = det(base, mdM, { now: 2000, createId: () => "e2", redact: (t) => t.replaceAll("sk-secret-999", "[REDACTED]") });
    expect(md.event).toEqual({ id: "e2", kind: "reply_completed", topicId: "root", summary: "MacMini 这边的实测也全部通过了", createdAt: 2000 });
    const att = det(md.next, [...mdM, asst(11, "", { responseId: 11, attachments: [{ id: "a1", name: "report.pdf", kind: "file", mimeType: "application/pdf", size: 100 }] })], { now: 2001, createId: () => "e3" });
    expect(att.event?.summary).toBe("已发送 report.pdf");

    const m1 = [disp(20, 100), asst(21, "已安排后台开发。", { responseId: 100 })];
    const r1 = det(base, m1, { topicId: "topic_work", topicTitle: "重构登录" });
    expect(r1.event).toBeNull();
    const m2 = [...m1, asst(25, "", { responseId: 101, toolCalls: [{ id: "c1", name: "kulo_inspect", argsSummary: "{}" }] })];
    const r2 = det(r1.next, m2, { topicId: "topic_work", topicTitle: "重构登录" });
    expect(r2.event).toBeNull();
    const m3 = [...m2, asst(30, "重构已完成。", { responseId: 102 })];
    expect(det(r2.next, m3, { topicId: "topic_work", topicTitle: "重构登录", now: 5678, createId: () => "e4" }).event)
      .toEqual({ id: "e4", kind: "reply_completed", topicId: "topic_work", topicTitle: "重构登录", summary: "重构已完成。", createdAt: 5678 });

    const attn = det(base, [disp(40, 200, "T-2"), asst(41, "请确认。", {
      responseId: 200,
      parts: [{ partId: "p1", type: "markdown", text: "请确认。" }, { partId: "p2", type: "ui", cardId: "c1", fallbackText: "确认", card: card("c1", "合并变更 sk-secret-123") }],
    })], { topicId: "topic_sec", topicTitle: "发布 sk-secret-123", now: 9000, createId: () => "e5", redact: (t) => t.replaceAll("sk-secret-123", "[REDACTED]") });
    expect(attn.event).toEqual({ id: "e5", kind: "attention_required", topicId: "topic_sec", topicTitle: "发布 [REDACTED]", summary: "合并变更 [REDACTED]", createdAt: 9000 });

    const ab = det(base, [], { live: { ...idle, runFailure: { taskId: 1, reason: "aborted" } } });
    expect(ab.event).toBeNull();
    const failLive = { ...idle, runFailure: { taskId: 2, reason: "rate_limit" as const, detail: "429" } };
    const fl = det(ab.next, [], { live: failLive, now: 9999, createId: () => "e6" });
    expect(fl.event).toEqual({ id: "e6", kind: "run_failed", topicId: "root", summary: expect.any(String), createdAt: 9999 });
    expect(fl.event?.summary?.length).toBeGreaterThan(0);
    expect(det(fl.next, [], { live: failLive }).event).toBeNull();

    for (const b of ["io.kulo.desktop", "io.kulo.desktop.dev", "io.kulo.app", "io.moco.desktop.dev"]) {
      expect(isMacOsSensitiveBundleId(b)).toBe(true);
      expect(isSensitiveNotificationPayload({ appId: b, title: "回复完成", body: "主会话" })).toBe(true);
    }
    expect(isMacOsSensitiveBundleId("com.tencent.xinWeChat")).toBe(false);
  });
});
