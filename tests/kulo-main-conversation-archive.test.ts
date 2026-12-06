import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as kernel from "acp-kernel";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  Harness, MemoryStorage, UserEntry, createRegistry, defineExtension, defineTask, type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  isMacOsSensitiveBundleId, isSensitiveNotificationPayload,
  type ChatDisplayItem, type LiveStreamState, type TicketRecord, type UiCardSnapshot,
} from "@kulo/protocol";
import { createTopicNotificationBaseline, detectMainSessionNotification } from "../packages/hub/src/session-notifications.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloWorkingMemoryDoc, bucketIdForScope, commitWorkingMemory, computeMemoryFingerprint, formatLocalDate, upsertWorkingMemoryRecord } from "../packages/hub/src/working-memory.js";
import { ActionConfirmationsDoc } from "../packages/hub/src/action-confirmations.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import {
  ContextBlocksEntry, ContextCompactionDoc, createContextCompactionController, validateBillionKernel,
} from "../packages/hub/src/context-compaction.js";
import { abortConversationSafely } from "../packages/hub/src/conversation-abort.js";
import { MediaNoticesDoc } from "../packages/hub/src/hub-media-delivery.js";
import { KuloMediaJobsDoc } from "../packages/hub/src/media-jobs.js";
import { parseFlushExtraction } from "../packages/hub/src/memory-flush.js";
import { isActiveRootConversation, resolveActiveRootConversationId } from "../packages/hub/src/state.js";
import { rehomeRootWorkingMemoryOnArchive } from "../packages/hub/src/working-memory.js";
import { mergeChatSubmissions, reconcileSubmissions, type PendingSubmissionBackup } from "../packages/web/src/features/chat/reliable-outbox.js";
import { consumedOutboxReceipts } from "../packages/web/src/features/chat/reliable-outbox.js";
import type { ReliableOutboxRecord } from "../packages/web/src/features/chat/reliable-outbox.js";
import { evaluateTopicConversationFrame } from "../packages/web/src/features/shell/root-rotation.js";
import { makeUiFormCard } from "./helpers/domain-fixtures.js";
import {
  createHubFixture, createScriptedModels, extractSystemText, sendAndWait, textTurn, type HubFixture,
} from "./helpers/hub-harness.js";
import { createGate, registerCleanup, useTempDir } from "./helpers/temp-env.js";

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);

async function archiveHub(replies: string[], o: { stateDir?: string; http?: boolean } = {}) {
  let i = 0;
  const f = await createHubFixture({
    prefix: "kulo-arch-", http: o.http, config: o.stateDir ? { stateDir: o.stateDir } : undefined,
    respond: (r) => extractSystemText(r).includes("working-memory ledger entries")
      ? textTurn('{"items":[]}')
      : textTurn(replies[i++] ?? `r#${i}`),
  });
  const { hub } = f;
  const rootId = () => Number(hub.rootConversation.id);
  const sendIdle = async (t: string) => {
    const s = await sendAndWait(hub, t);
    await hub.rootConversation.waitForIdle(ctx);
    return s;
  };
  const arch = async (expectedConversationId: number) => {
    const r = await hub.archiveMainConversation({ expectedConversationId });
    if (!r.archived) throw new Error("expected archived");
    return r;
  };
  const err409 = (expectedConversationId: number, code: string) =>
    expect(hub.archiveMainConversation({ expectedConversationId })).rejects.toMatchObject({ status: 409, code });
  const snap = <T>(doc: T) => hub.harness.snapshot(doc as never, ctx) as Promise<any>;
  const tx = (fn: (t: any) => Promise<void> | void) => hub.harness.commit(fn, ctx);
  return { ...f, hub, rootId, sendIdle, arch, err409, snap, tx };
}

const mkTkt = (over: Partial<TicketRecord> & { id: string }): TicketRecord => ({
  commandId: `cmd:${over.id}`, title: over.id, goal: "g", scope: "s", role: "coder", envId: "local",
  workspaceDir: "/tmp/ws", status: "closed", runEpoch: 1, workerConversationId: 900,
  originConversationId: 1, originTopicId: "root", createdAt: 1000, updatedAt: 2000, ...over,
}) as TicketRecord;

type WmSeed = [string, string, "fact" | "decision" | "event", "user_decision" | "ticket_outcome", string, number, string?];
const seedWm = (hub: HubFixture["hub"], items: WmSeed[]) =>
  commitWorkingMemory(hub.harness, (x) => x, (doc) => {
    const date = formatLocalDate(Date.now());
    for (const [id, bucketId, category, evidenceLevel, summary, conversationId, projectId] of items) {
      upsertWorkingMemoryRecord(doc, {
        id, bucketId, category, evidenceLevel, status: "active", date, summary,
        fingerprint: computeMemoryFingerprint(category, summary),
        provenance: { conversationId, topicId: "root", entryId: 1, sourceRole: projectId ? "system_ticket" : "user", ...(projectId ? { projectId } : {}) },
        createdAt: 10, updatedAt: 10,
      });
    }
  }, ctx);

const sleepTask = (name: string) => defineTask<Record<string, never>, { phase: "wait" }, null>({
  name, version: 1, initial: () => ({ phase: "wait" }),
  phases: { wait: async (_t, rt, c) => void await rt.commit(async () => ({ status: "sleeping", until: rt.now() + 60_000, checkpoint: { phase: "wait" } }), c) },
  abort: async (_t, rt, c) => void await rt.commit(async () => ({ status: "terminal", outcome: { status: "aborted" } }), c),
});

describe("Main conversation Archive & Rotate", () => {
  it("rotates consecutively, persists across restart, empty no-op, startup finalize replay", async () => {
    const f = await archiveHub(["第一代回复", "第二代回复", "第三代回复"]);
    const c1 = f.rootId();
    eq(await f.hub.archiveMainConversation({ expectedConversationId: c1 }), { archived: false, reason: "empty_conversation", rootConversationId: c1 });
    await f.sendIdle("第一代：ALPHA");
    const r1 = await f.arch(c1);
    mo(r1.archivedTopic, { archived: true, archivedFromRoot: true, conversationId: c1 });
    expect(r1.rootConversationId).toBeGreaterThan(c1);
    is(f.rootId(), r1.rootConversationId);

    is((await f.sendIdle("第二代消息")).status, "done");
    const v2 = await f.hub.getTopicView("root");
    eq([v2.conversationId, v2.messages.some((m) => m.role === "assistant" && m.text.includes("第二代回复")), v2.messages.some((m) => m.text.includes("ALPHA"))],
      [r1.rootConversationId, true, false]);

    const r2 = await f.arch(r1.rootConversationId);
    is(r2.archivedTopic.conversationId, r1.rootConversationId);
    expect(r2.rootConversationId).toBeGreaterThan(r1.rootConversationId);
    is((await f.sendIdle("第三代消息")).status, "done");
    const gen3 = r2.rootConversationId;
    await f.close();

    const re = await archiveHub(["重启回复"], { stateDir: f.stateDir });
    is(re.rootId(), gen3);
    const snap = await re.hub.getFullClientSnapshot("root");
    mo(snap, { activeTopicId: "root", activeConversationId: gen3 });
    const arch = snap.topics.filter((t) => t.archivedFromRoot);
    eq([snap.messages.some((m) => m.text.includes("第三代消息")), snap.messages.some((m) => m.text.includes("ALPHA")), arch.length, arch.every((t) => t.archived)],
      [true, false, 2, true]);
    const st = await re.snap(KuloStateDoc);
    eq([resolveActiveRootConversationId(st), isActiveRootConversation(gen3, st), isActiveRootConversation(c1, st)], [gen3, true, false]);

    const f2 = await archiveHub(["r1", "r2"]);
    const oc = f2.rootId();
    await f2.sendIdle("旧主对话");
    await seedWm(f2.hub, [["wm-1", "topic:root", "fact", "user_decision", "旧事实", oc]]);
    const rr = await f2.arch(oc);
    const [nc, archId] = [rr.rootConversationId, rr.archivedTopic.id];
    await f2.sendIdle("旋转后的新消息");
    const inject = (x: typeof f2, early: boolean) => x.tx(async (t) => {
      (await t.doc(KuloStateDoc)).pendingMainArchiveFinalize = {
        oldConvId: oc, newConvId: nc, archivedTopicId: archId, tailEntryId: 2, createdAt: Date.now(),
        steps: { reconfiguredOld: early, watchedNew: early, rehomedWorkingMemory: false, dispatchedFlush: false, reboundBuiltinMemory: false },
      };
    });
    await inject(f2, false);
    await f2.close();
    const re1 = await archiveHub(["继续"], { stateDir: f2.stateDir });
    const v = await re1.hub.getTopicView("root");
    eq([(await re1.snap(KuloStateDoc))?.pendingMainArchiveFinalize, v.conversationId, v.messages.some((m) => m.text.includes("旋转后的新消息")), (await re1.snap(KuloWorkingMemoryDoc))?.cursors?.[String(nc)]?.needsBaselineRefresh],
      [undefined, nc, true, undefined]);
    await re1.hub.deleteTopic(archId, ctx);
    await inject(re1, true);
    await re1.close();
    const re2 = await archiveHub([], { stateDir: f2.stateDir });
    eq([(await re2.snap(KuloWorkingMemoryDoc))?.cursors?.[String(oc)], (await re2.snap(KuloStateDoc))?.pendingMainArchiveFinalize], [undefined, undefined]);
  });

  it("blockers, HTTP security, ticket migration, write-freeze, and clean restore", async () => {
    const f = await archiveHub(["回复一", "还原后回复"], { http: true });
    const c1 = f.rootId();
    await f.sendIdle("归档前对话");
    await f.err409(c1 + 99, "root_conversation_changed");

    const blockers: Array<[string, any, (d: any) => void, (d: any) => void]> = [
      ["blocking_tickets", KuloStateDoc, (d) => { d.tickets["T-blk"] = mkTkt({ id: "T-blk", finalRelayPending: true, originConversationId: c1 }); }, (d) => { delete d.tickets["T-blk"].finalRelayPending; }],
      ["pending_confirmations", ActionConfirmationsDoc, (d) => {
        d.byId = { ...d.byId, c1: { id: "c1", conversationId: c1, kind: "host_action", fingerprint: "fp", status: "pending", actionMap: {}, createdAt: 1, payload: { kind: "host_action", envId: "local", envName: "local", summary: "t", commands: ["echo hi"] } } };
      }, (d) => { delete d.byId?.c1; }],
      ["pending_media_jobs", KuloMediaJobsDoc, (d) => {
        d.jobs["mj-1"] = { id: "mj-1", kind: "image", status: "running", capabilityId: "cap", modelId: "img", prompt: "cat", count: 1, source: { conversationId: c1, topicId: "root" }, createdAt: 1, updatedAt: 1, fingerprint: "fp", connection: { id: "c1", adapter: "openai-image", name: "n", baseUrl: "https://example.test", origin: "https://example.test", revision: 1, hasCredential: true } };
      }, (d) => { delete d.jobs["mj-1"]; }],
      ["pending_media_relays", MediaNoticesDoc, (d) => { d.pendingRelays = { [String(c1)]: [{ eventKey: "ev-1", jobId: "mj-1", kind: "completed", queuedAt: 1 }] }; }, (d) => { delete d.pendingRelays; }],
    ];
    for (const [code, doc, set, clr] of blockers) {
      await f.tx(async (t) => set(await t.doc(doc)));
      await f.err409(c1, code);
      await f.tx(async (t) => clr(await t.doc(doc)));
    }

    f.hub.voiceCalls.taskUpdated("root", "T-blk", "done", "closed");
    is(f.hub.voiceCalls.hasActiveOrPendingCallForTopic("root"), false);

    const post = <T = any>(body: unknown, o: { token?: string | null; origin?: string } = {}) =>
      f.api!.post<T>("/api/topics/root/archive", body, { ...(o.token !== undefined ? { token: o.token } : {}), headers: { origin: o.origin ?? f.server!.url } });
    is((await post({ expectedConversationId: c1 }, { token: null })).status, 401);
    const xOrg = await post({ expectedConversationId: c1 }, { origin: "https://evil.example" });
    eq([xOrg.status, xOrg.headers.get("cache-control")], [403, "no-store"]);
    is((await post({ expectedConversationId: c1, extra: true })).status, 400);

    const card = await f.hub.uiCards.show(makeUiFormCard("卡片"), { conversationId: c1, callId: "tc-1", actorRole: "router" });
    const ok = await post({ expectedConversationId: c1 });
    eq([ok.status, ok.headers.get("cache-control"), ok.data.archived], [200, "no-store", true]);
    const archId = ok.data.archivedTopic.id;
    mo((await f.snap(KuloStateDoc))?.tickets["T-blk"], { originTopicId: archId, originConversationId: c1 });

    for (const op of [
      () => f.hub.sendUserMessage("写归档", { topicId: archId }),
      () => f.hub.retryTurn(archId),
      () => f.hub.compactTopic(archId),
      () => f.hub.uiCards.submit({ cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, values: {}, commandId: "c-arch" }, { conversationId: c1 }),
      () => f.hub.voiceCalls.create({ topicId: archId, principalId: "local", clientId: "c", commandId: "v1" }),
    ]) await expect(op()).rejects.toMatchObject({ status: 409, code: "topic_archived" });

    is((await f.hub.patchTopic(archId, { archived: false })).archived, false);
    is(f.rootId(), ok.data.rootConversationId);
    is((await sendAndWait(f.hub, "还原发言", { topicId: archId })).status, "done");
  });

  it("CAS, Lost-ACK dedup, Web outbox, flush extraction, memory rehome, safe abort", async () => {
    const f = await archiveHub(["旧代回复"]);
    const c1 = f.rootId();
    const reqId = "req-lost-1";
    const send = { type: "chat.send" as const, topicId: "root", expectedConversationId: c1, content: "断网消息", requestId: reqId };
    is((await f.hub.deliverClientMessage(send)).conversationId, c1);
    await f.hub.rootConversation.waitForIdle(ctx);
    const c2 = (await f.arch(c1)).rootConversationId;
    mo(await f.hub.deliverClientMessage(send), { deduplicated: true, conversationId: c1 });
    for (const msg of [
      { ...send, content: "s", requestId: "r-s" },
      { type: "chat.abort" as const, topicId: "root", expectedConversationId: c1, requestId: "a-s" },
      { type: "chat.retry" as const, topicId: "root", expectedConversationId: c1, requestId: "t-s" },
    ]) await expect(f.hub.deliverClientMessage(msg)).rejects.toMatchObject({ status: 409, code: "root_conversation_rotated" });
    mo(await f.hub.getTopicView("root"), { conversationId: c2, messages: [] });

    const env = { ...send, content: "old", whenBusy: "steer" as const };
    const sub: PendingSubmissionBackup = {
      topicId: "root", draftKey: "topic:root", envelope: env, rawUserText: "old", draftAttachments: [],
      state: "accepted", localMessageId: -1, createdAt: 1000, conversationId: c1,
    };
    eq([mergeChatSubmissions([], [sub], "root", c2).length, reconcileSubmissions([sub], [], "root", c2).length], [0, 0]);
    const rec: ReliableOutboxRecord = {
      id: reqId, scope: "s", sequence: 1, createdAt: 1000, envelope: env, state: "accepted", attempt: 1, nextAttemptAt: 0,
      ack: { topicId: "root", conversationId: c1, submissionId: 10, delivery: "accepted" },
    };
    eq(consumedOutboxReceipts([rec], [], "root", c2), [reqId]);
    const evalF = (frameConversationId: number, activeConversationId: number) => evaluateTopicConversationFrame({
      frameTopicId: "root", frameVersion: undefined, frameConversationId, activeTopicId: "root",
      activeConversationId, selectionVersion: 1, versionedSelections: true, changingTopic: false,
    });
    eq([evalF(c2, c2), evalF(c2, c1), evalF(c1, c2)], [{ accept: true }, { accept: true, rotatedTo: c2 }, { accept: false }]);

    const batch = [{ entryId: 1, role: "user" as const, text: "偏好简洁", timestamp: 1000, charOffset: 0, isPartial: false }];
    const parse = (rawJson: string) => parseFlushExtraction({ rawJson, batch, conversationId: 1, topicId: "t1", redact: (x) => x });
    eq([parse("{truncated..."), parse('{"items":[]}')], [{ ok: false, reason: "invalid_json" }, { ok: true, records: [] }]);

    await seedWm(f.hub, [
      ["r-root", "topic:root", "fact", "user_decision", "局部记录", c2],
      ["r-glob", "global", "decision", "user_decision", "全局中文", c2],
      ["r-proj", bucketIdForScope({ kind: "project", projectId: "proj-1" }), "event", "ticket_outcome", "项目事件", c2, "proj-1"],
    ]);
    const bm = f.hub.memoryRuntime.builtinMemory;
    await bm.start(ctx);
    const bmItem = { bank: "private" as const, scopeKind: "topic" as const, topicId: "root", conversationId: c2, source: "flush" as const, evidenceLevel: "user_decision" as const, category: "fact" as const };
    await bm.store.retain({ ...bmItem, callerRole: "router", sourceId: "flush:rebind", content: "内置记忆条目", now: Date.now() });
    await f.tx(async (t) => {
      const d = await t.doc(BuiltinMemoryDoc);
      d.pendingDeliveries["flush:pending"] = { ...bmItem, sourceId: "flush:pending", content: "待落盘条目", clearEpoch: d.clearTargetEpoch, engineEpoch: d.engineEpoch, createdAt: Date.now() };
    });
    mo(await rehomeRootWorkingMemoryOnArchive({
      harness: f.hub.harness, redact: (x) => x, oldConvId: c2, newConvId: 99,
      archivedTopicId: "topic-arch-1", tailEntryId: 5, archivedDeleted: false, context: ctx,
    }), { movedRecords: 1, reboundRecords: 2 });
    const wm = await f.snap(KuloWorkingMemoryDoc);
    is(wm?.buckets["topic:root"], undefined);
    for (const k of ["topic:topic-arch-1", "global", "project:proj-1"]) is(wm?.buckets[k]?.[0]?.provenance.topicId, "topic-arch-1");
    eq([wm?.cursors?.[String(c2)]?.pendingTargetMaxEntryId, wm?.cursors?.["99"]?.needsBaselineRefresh], [5, undefined]);

    await f.hub.memoryRuntime.rebindArchivedRootConversation(c2, "topic-arch-1", ctx);
    is((await f.snap(BuiltinMemoryDoc))?.pendingDeliveries["flush:pending"]?.topicId, "topic-arch-1");
    is((await bm.store.recall("内置记忆条目", { callerRole: "router", bank: "private", topicId: "topic-arch-1", limit: 5 })).some((x) => x.topicId === "topic-arch-1"), true);

    const [prot, ord] = [sleepTask("kulo.memory-service-operation"), sleepTask("kulo.test-ordinary-bg")];
    const reg = createRegistry();
    reg.install(defineExtension({ name: "test-safe-abort", tasks: [prot, ord] }));
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: reg }, ctx);
    registerCleanup(() => h.close(ctx));
    const rootC = await h.root(ctx);
    const ids = await h.commit(async (t) => ({
      p: await t.createTask(prot, {}, { ownership: { kind: "conversation" }, conversationId: rootC.id, background: true }),
      o: await t.createTask(ord, {}, { ownership: { kind: "conversation" }, conversationId: rootC.id, background: true }),
    }), ctx);
    await abortConversationSafely(h, rootC, ctx);
    const tIds = (await h.inspect(ctx)).tasks.map((t) => t.record.id);
    eq([tIds.includes(ids.p), tIds.includes(ids.o)], [true, false]);
  });
});

describe("Billion Context compaction & main-session notifications", () => {
  const wire = (r: TranscriptContext) => JSON.stringify(r.messages);
  const isBC = (r: TranscriptContext) => wire(r).includes("You summarize historical conversation records");
  const isNat = (r: TranscriptContext) => wire(r).includes("You are a context summarization assistant");
  const errTurn = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });
  const sumReply = (req: TranscriptContext) => Object.assign(
    fauxAssistantMessage([fauxText(wire(req).includes("ORIGINAL=137") ? "保留 ORIGINAL=137。" : "保留目标与约束。")]),
    { usage: { input: 11, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
  );

  type CompOpts = {
    storage?: Storage; maxSourceChars?: number; reserveTokens?: number; automatic?: boolean; retry?: boolean; isActive?: () => boolean;
    respond?: (r: TranscriptContext, sig?: AbortSignal) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>;
  };

  async function compApp(o: CompOpts = {}) {
    let harness!: Harness;
    const reqs: TranscriptContext[] = [];
    const used: number[] = [];
    const sc = createScriptedModels({
      provider: "context-test", models: [{ id: "model", contextWindow: 2048, maxTokens: 512 }],
      respond: async (req, call) => {
        reqs.push(structuredClone(req));
        if (call.options?.signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
        return o.respond ? o.respond(req, call.options?.signal) : sumReply(req);
      },
    });
    const origSimple = sc.models.completeSimple.bind(sc.models);
    vi.spyOn(sc.models, "completeSimple").mockImplementation(async (...a) => {
      const m = await origSimple(...a);
      used.push(m.usage.input);
      return m;
    });
    const ctrl = createContextCompactionController({
      getHarness: () => harness, getKernel: async () => ({ version: "0.0.101", kernel: validateBillionKernel(kernel) }),
      getReserveTokens: () => o.reserveTokens ?? 512, isActive: o.isActive, maxSourceChars: o.maxSourceChars ?? 512,
    });
    const reg = createRegistry();
    reg.install(ctrl.extension);
    harness = await Harness.open(o.storage ?? new MemoryStorage(), {
      models: sc.models, registry: reg,
      settings: {
        retry: { enabled: o.retry ?? false, maxRetries: 1, baseDelayMs: 1 },
        compaction: { enabled: o.automatic ?? false, keepRecentTokens: 128, reserveTokens: o.reserveTokens ?? 512, backgroundTokens: 0 },
      },
    }, ctx);
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, {
      agent: { model: { provider: "context-test", modelId: "model" }, thinkingLevel: "off", extensions: [ctrl.extension] },
    });
    const seed = (n = 8, chars = 220) => conv.commit(async (tx) => {
      for (let i = 0; i < n; i++) {
        await tx.appendEntry(UserEntry, conv.id, {
          model: [{ role: "user", content: `${i === 0 ? "ORIGINAL=137 " : ""}段${i} ${"记录".repeat(chars / 2)}`, timestamp: i }],
        });
      }
    }, ctx);
    const waitCompact = async (taskId: Awaited<ReturnType<typeof conv.compact>>) => {
      const done = await harness.waitForTask(taskId, ctx);
      is(done.state.outcome.status, "completed");
      if (done.state.outcome.status === "completed" && done.state.outcome.result.submissionId !== undefined) {
        is((await (await harness.submission(done.state.outcome.result.submissionId, ctx))!.wait(ctx)).status, "done");
      }
      await ctrl.reconcile(conv.id, ctx);
    };
    const compact = async () => waitCompact(await conv.compact(undefined, ctx));
    const input = async (content: string) => (await conv.submit({ type: "input", content }, ctx)).wait(ctx);
    const snap = () => ctrl.snapshot(conv.id);
    const entries = (limit = 100) => conv.entries({}, limit, undefined, ctx);
    const ctxJson = async () => JSON.stringify((await conv.context(ctx)).messages);
    const checkUsage = async () => is((await harness.usage(ctx)).models["context-test/model"]?.input, used.reduce((s, v) => s + v, 0));
    const compReasons = async () => (await entries(200)).items.filter((e) => e.kind === "pi.compaction").map((e) => e.data);
    return { harness, ctrl, conv, reqs, used, seed, waitCompact, compact, input, snap, entries, ctxJson, checkUsage, compReasons };
  }

  async function runBC(o: CompOpts = {}, c: { count?: number; chars?: number; enabled?: boolean } = {}) {
    const a = await compApp(o);
    await a.seed(c.count, c.chars);
    if (c.enabled !== false) await a.ctrl.setEnabled(a.conv.id, true, ctx);
    await a.compact();
    return a;
  }

  it("native default, stop fence, T1/T2 blocks, edits, fallback, bounds, and retries", async () => {
    const def = await runBC({}, { enabled: false });
    eq([def.reqs.length, isBC(def.reqs[0]!), (await def.entries()).items.filter((e) => e.kind === ContextBlocksEntry.kind).length], [1, false, 0]);

    let active = true;
    const fen = await compApp({ isActive: () => active });
    await fen.seed();
    await fen.ctrl.setEnabled(fen.conv.id, true);
    active = false;
    await fen.compact();
    is(fen.reqs.every((r) => !isBC(r)), true);

    const a = await compApp();
    await a.seed();
    const orig = await a.entries();
    await a.ctrl.setEnabled(a.conv.id, true, ctx);
    await a.compact();
    expect(a.reqs.length).toBeGreaterThan(2);
    is(a.reqs.every(isBC), true);
    const ents = await a.entries();
    const blocks = (ents.items.find((e) => e.kind === ContextBlocksEntry.kind)!.data as { blocks: kernel.CompressionBlock[] }).blocks;
    eq([blocks.some((b) => b.tier === 1), blocks.some((b) => b.tier === 2 && b.active)], [true, true]);
    const aCtx = await a.conv.context(ctx);
    expect(JSON.stringify(aCtx.messages)).toContain("ORIGINAL=137");
    is(aCtx.head?.id, (await a.snap())?.active?.checkpointEntryId);
    for (const e of orig.items) is(ents.items.some((c) => c.id === e.id), true);
    await a.checkUsage();

    const prevN = a.reqs.length;
    await a.ctrl.setEnabled(a.conv.id, false);
    await a.seed(3);
    await a.compact();
    is(a.reqs.slice(prevN).some(isBC), false);
    expect(wire(a.reqs[prevN]!)).toContain("ORIGINAL=137");
    await a.input("继续");
    is((await a.snap())?.enabled, false);

    const ed = await compApp();
    await ed.seed();
    const first = (await ed.conv.entries({ order: "ascending" }, 100, undefined, ctx)).items[0]!;
    await ed.conv.commit((tx) => tx.appendEntry(ed.conv.id, {
      kind: "test.edit",
      edits: [{ target: first.id, action: "replace", messages: [{ role: "user", content: "CORRECTED=208 " + "更正。".repeat(25), timestamp: 1 }] }],
    }), ctx);
    await ed.ctrl.setEnabled(ed.conv.id, true);
    await ed.compact();
    eq([ed.reqs.some((r) => wire(r).includes("CORRECTED=208")), ed.reqs.every((r) => !wire(r).includes("ORIGINAL=137"))], [true, true]);
    expect((await ed.snap())?.active).not.toBeNull();

    const fail = await runBC({ respond: (r) => (isBC(r) ? errTurn("summary provider unavailable") : sumReply(r)) });
    const fs = await fail.snap();
    expect(fs?.lastError).toContain("summary provider unavailable");
    eq([Object.values(fs?.jobs ?? {})[0]?.status, fs?.active, fail.reqs.filter(isBC).length, fail.reqs.filter((r) => !isBC(r)).length],
      ["failed", null, 1, 1]);

    const bnd = await runBC({ maxSourceChars: 256, reserveTokens: 256 }, { count: 40, chars: 300 });
    expect(bnd.reqs.length).toBeGreaterThan(20);
    for (const r of bnd.reqs) expect(wire(r).length).toBeLessThan(1400);
    expect((await bnd.snap())?.active?.blockCount).toBeGreaterThan(20);

    let tripped = false;
    const ret = await runBC({
      retry: true,
      respond: (r) => (isBC(r) && !tripped ? ((tripped = true), errTurn("503 service unavailable")) : sumReply(r)),
    }, { count: 4 });
    eq([ret.reqs.every(isBC), ret.used.length], [true, ret.reqs.length]);
    await ret.checkUsage();
    expect((await ret.snap())?.active).not.toBeNull();
  });

  it("threshold/overflow, drain stop, SQLite reopen persistence, interrupted resume", async () => {
    const th = await compApp({ automatic: true, maxSourceChars: 512, reserveTokens: 512 });
    await th.seed(40, 300);
    await th.ctrl.setEnabled(th.conv.id, true);
    await th.input("继续");
    expect(await th.compReasons()).toContainEqual({ reason: "threshold" });
    is(th.reqs.filter(isNat).length, 0);

    let ov = false;
    const ovApp = await compApp({
      automatic: true, maxSourceChars: 1024,
      respond: (r) => (!isBC(r) && !ov ? ((ov = true), errTurn("maximum context length exceeded")) : sumReply(r)),
    });
    await ovApp.seed();
    await ovApp.ctrl.setEnabled(ovApp.conv.id, true);
    is((await ovApp.input("继续")).status, "done");
    expect(await ovApp.compReasons()).toContainEqual({ reason: "overflow" });
    is(ovApp.reqs.filter(isNat).length, 0);

    const [started, gate] = [createGate(), createGate()];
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
    await dr.seed(4);
    await dr.ctrl.setEnabled(dr.conv.id, true);
    const drTask = await dr.conv.compact(undefined, ctx);
    await started.promise;
    let stopped = false;
    const stopP = dr.ctrl.setEnabled(dr.conv.id, false).then(() => { stopped = true; });
    await new Promise<void>((r) => setImmediate(r));
    is(stopped, false);
    gate.resolve();
    await stopP;
    eq([(await dr.harness.waitForTask(drTask, ctx)).state.outcome.status, dr.reqs.every(isBC)], ["completed", true]);
    expect(await dr.ctxJson()).toContain("ORIGINAL=137");

    const f1 = path.join(useTempDir("kulo-ctx-re-"), "kulo.sqlite");
    const s1 = await runBC({ storage: await openNodeSqliteStorage(f1) });
    const snap1 = await s1.snap();
    await s1.harness.close(ctx);
    const s2 = await compApp({ storage: await openNodeSqliteStorage(f1) });
    eq([s2.conv.id, (await s2.snap())?.active, s2.reqs.length, (await s2.harness.snapshot(ContextCompactionDoc, s2.conv.id, ctx))?.enabled],
      [s1.conv.id, snap1?.active, 0, true]);
    await s2.ctrl.setEnabled(s2.conv.id, false);
    await s2.input("重启后");
    expect(wire(s2.reqs[0]!)).toContain("ORIGINAL=137");

    const f2 = path.join(useTempDir("kulo-ctx-intr-"), "kulo.sqlite");
    const waiting = createGate();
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
    await p1.seed();
    await p1.ctrl.setEnabled(p1.conv.id, true);
    const intr = await p1.conv.compact(undefined, ctx);
    await waiting.promise;
    await p1.seed(3, 180);
    await p1.harness.close(ctx);
    const p2 = await compApp({ storage: await openNodeSqliteStorage(f2) });
    await p2.waitCompact(intr);
    expect((await p2.snap())?.active?.epoch).toBeGreaterThan(1);
    is(p2.reqs.filter((r) => isBC(r) && wire(r).includes("entry-2.message-0.part-0")).length, 0);
    expect(await p2.ctxJson()).toContain("ORIGINAL=137");
  });

  it("main-session notifications, redaction, failure dedup, Kulo bundle IDs", () => {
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
    let nid = 0;
    const det = (prev: ReturnType<typeof createTopicNotificationBaseline>, messages: ChatDisplayItem[], extra: Partial<Parameters<typeof detectMainSessionNotification>[0]> = {}) =>
      detectMainSessionNotification({ topicId: "root", previous: prev, messages, live: idle, createId: () => `e${++nid}`, ...extra });

    const init = [asst(10, "历史回复", { responseId: 1 })];
    const same = det(createTopicNotificationBaseline(init, idle), init);
    const stream = det(same.next, [...init, asst(12, "整理…", { responseId: 2 })], { live: busy });
    eq([same.event, stream.event], [null, null]);
    const done = det(stream.next, [...init, asst(12, "全部修改已完成。", { responseId: 2 })], { now: 1234 });
    eq(done.event, { id: "e1", kind: "reply_completed", topicId: "root", summary: "全部修改已完成。", createdAt: 1234 });

    const base = createTopicNotificationBaseline([], idle);
    const mdM = [asst(10, "好的，**MacMini** 这边的实测也全部通过了：\n\n- `bilibili.com`\n- 密钥 sk-secret-999", { responseId: 10 })];
    const md = det(base, mdM, { now: 2000, redact: (t) => t.replaceAll("sk-secret-999", "[REDACTED]") });
    eq(md.event, { id: "e2", kind: "reply_completed", topicId: "root", summary: "MacMini 这边的实测也全部通过了", createdAt: 2000 });
    const attM = asst(11, "", { responseId: 11, attachments: [{ id: "a1", name: "report.pdf", kind: "file", mimeType: "application/pdf", size: 100 }] });
    is(det(md.next, [...mdM, attM], { now: 2001 }).event?.summary, "已发送 report.pdf");

    const wOpt = { topicId: "topic_work", topicTitle: "重构登录" };
    const m1 = [disp(20, 100), asst(21, "已安排后台开发。", { responseId: 100 })];
    const r1 = det(base, m1, wOpt);
    const m2 = [...m1, asst(25, "", { responseId: 101, toolCalls: [{ id: "c1", name: "kulo_inspect", argsSummary: "{}" }] })];
    const r2 = det(r1.next, m2, wOpt);
    eq([r1.event, r2.event], [null, null]);
    eq(det(r2.next, [...m2, asst(30, "重构已完成。", { responseId: 102 })], { ...wOpt, now: 5678 }).event,
      { id: "e4", kind: "reply_completed", ...wOpt, summary: "重构已完成。", createdAt: 5678 });

    const attn = det(base, [disp(40, 200, "T-2"), asst(41, "请确认。", {
      responseId: 200,
      parts: [
        { partId: "p1", type: "markdown", text: "请确认。" },
        { partId: "p2", type: "ui", cardId: "c1", fallbackText: "确认", card: card("c1", "合并变更 sk-secret-123") },
      ],
    })], { topicId: "topic_sec", topicTitle: "发布 sk-secret-123", now: 9000, redact: (t) => t.replaceAll("sk-secret-123", "[REDACTED]") });
    eq(attn.event, { id: "e5", kind: "attention_required", topicId: "topic_sec", topicTitle: "发布 [REDACTED]", summary: "合并变更 [REDACTED]", createdAt: 9000 });

    const ab = det(base, [], { live: { ...idle, runFailure: { taskId: 1, reason: "aborted" } } });
    const failLive = { ...idle, runFailure: { taskId: 2, reason: "rate_limit" as const, detail: "429" } };
    const fl = det(ab.next, [], { live: failLive, now: 9999 });
    is(ab.event, null);
    eq(fl.event, { id: "e6", kind: "run_failed", topicId: "root", summary: expect.any(String), createdAt: 9999 });
    expect(fl.event?.summary?.length).toBeGreaterThan(0);
    is(det(fl.next, [], { live: failLive }).event, null);

    for (const b of ["io.kulo.desktop", "io.kulo.desktop.dev", "io.kulo.app", "io.moco.desktop.dev"]) {
      eq([isMacOsSensitiveBundleId(b), isSensitiveNotificationPayload({ appId: b, title: "回复完成", body: "主会话" })], [true, true]);
    }
    is(isMacOsSensitiveBundleId("com.tencent.xinWeChat"), false);
  });
});
