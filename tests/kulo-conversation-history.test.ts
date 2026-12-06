import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as kernel from "acp-kernel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  AssistantEntry, CompactionEntry, Harness, InboxDoc, MemoryStorage, ToolResultEntry, UserEntry,
  createRegistry, defineExtension, defineTask,
  type Conversation, type ConversationId, type EntryDraft, type EntryId,
  type EntryRecord, type JsonObject, type Storage, type SubmissionId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  SIDE_QUESTION_MAX_USER_TURNS, SIDE_QUESTION_TTL_MS, formatSideQuestionInsertDraft,
  isMacOsSensitiveBundleId, isSensitiveNotificationPayload, parseBtwCommand,
  type ChatAttachment, type ChatDisplayItem, type ChatReplyReference, type ConversationFilesPage,
  type ConversationMessageWindow, type ConversationSearchPage, type LiveStreamState,
  type ProjectRecord, type TicketRecord, type TopicSummary, type UiCardSnapshot,
} from "@kulo/protocol";
import { ActionConfirmationsDoc } from "../packages/hub/src/action-confirmations.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import {
  ContextBlocksEntry, ContextCompactionDoc, createContextCompactionController, validateBillionKernel,
} from "../packages/hub/src/context-compaction.js";
import { abortConversationSafely } from "../packages/hub/src/conversation-abort.js";
import { KuloConversationHistory } from "../packages/hub/src/conversation-history.js";
import { wrapRedactedStorage } from "../packages/hub/src/credential-redaction.js";
import {
  DeliveryReceiptDoc, clientDeliveryIntent, validateReliableClientMessage, type ReliableClientMessage,
} from "../packages/hub/src/delivery-receipts.js";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import { MediaNoticesDoc } from "../packages/hub/src/hub-media-delivery.js";
import { createTopicTitleJob, parseTopicTitle, retryFailedTopicTitle } from "../packages/hub/src/hub-topic-manager.js";
import { KuloIdentityFiles } from "../packages/hub/src/identity-files.js";
import { KuloMediaJobsDoc } from "../packages/hub/src/media-jobs.js";
import { parseFlushExtraction } from "../packages/hub/src/memory-flush.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { createTopicNotificationBaseline, detectMainSessionNotification } from "../packages/hub/src/session-notifications.js";
import {
  KuloSettingsDoc, applySettingsBlockUpdate, hydrateSettingsFromConfig,
  rollbackSettingsToSnapshot, toPublicSettingsView, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import {
  SideQuestionService, SideQuestionsDoc, findSafeForkBoundary, selectSafeForkBoundaryFromDescending,
} from "../packages/hub/src/side-questions.js";
import { KuloSkills, KuloSkillsDoc, type KuloSkillsOptions } from "../packages/hub/src/skills.js";
import {
  KuloStateDoc, WorkerRecoveryEntry, applyTopicPreview, ensureDefaultRootTopic,
  isActiveRootConversation, isOrchestratorConversation, resolveActiveRootConversationId,
  summarizeTopicPreview, type KuloDurableState, type TopicTitleJob,
} from "../packages/hub/src/state.js";
import { createHistoryToolsExtension } from "../packages/hub/src/tools-history.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import {
  KuloWorkingMemoryDoc, bucketIdForScope, commitWorkingMemory, computeMemoryFingerprint,
  formatLocalDate, rehomeRootWorkingMemoryOnArchive, upsertWorkingMemoryRecord,
} from "../packages/hub/src/working-memory.js";
import {
  consumedOutboxReceipts, mergeChatSubmissions, reconcileSubmissions,
  type PendingSubmissionBackup, type ReliableOutboxRecord,
} from "../packages/web/src/features/chat/reliable-outbox.js";
import { evaluateTopicConversationFrame } from "../packages/web/src/features/shell/root-rotation.js";
import { makeTopicSummary, makeUiFormCard } from "./helpers/domain-fixtures.js";
import {
  createHubFixture, createScriptedModels, extractSystemText, sendAndWait, textTurn, toolTurn,
  waitForTopicSettled, type HubFixture, type HubFixtureOptions, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { connectHubWs, createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { createGate, registerCleanup, stubEnv, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "",
    KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
  });
});
afterEach(() => vi.restoreAllMocks());

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const rej = (p: Promise<unknown>, code: string, status?: number) =>
  expect(p).rejects.toMatchObject(status ? { status, code } : { code });
const kUser = (text: string, attachments: ChatAttachment[]) => ({ kuloContentVersion: 1, text, attachments });
const tRes = (toolName: string, text: string, toolCallId = "tc") => ({
  model: [{ role: "toolResult" as const, toolName, toolCallId, isError: false, content: [fauxText(text)], timestamp: 1100 }],
});
const pubData = (text: string, assets: ChatAttachment[] = []) => ({
  parts: [{ partId: "text", type: "markdown", text }, ...assets.map((a) => ({ partId: a.id, type: a.kind, assetId: a.id }))],
  fallbackText: text,
}) as JsonObject;
const asstDraft = (content: unknown[]) => ({ model: [{ ...fauxAssistantMessage([]), content }] });
const readTxt = (p: string) => fs.readFileSync(p, "utf8");
const waitAbort = (sig?: AbortSignal) => new Promise<void>((res) => {
  if (sig?.aborted) res();
  else sig?.addEventListener("abort", () => res(), { once: true });
});
async function collectPages<T>(fn: (c?: string) => Promise<{ items: T[]; nextCursor?: string }>) {
  const out: T[] = [];
  for (let c: string | undefined; ;) {
    const p = await fn(c);
    out.push(...p.items);
    if (!p.nextCursor) return out;
    c = p.nextCursor;
  }
}
function spyEntries(conv: Conversation, onCall: (a: Parameters<Conversation["entries"]>, n: number) => void) {
  const proto: Conversation = Object.getPrototypeOf(conv);
  const orig = proto.entries;
  return vi.spyOn(proto, "entries").mockImplementation(async function (this: Conversation, ...a) {
    const p = await orig.apply(this, a);
    onCall(a, p.items.length);
    return p;
  });
}

async function histFx(opts: { dir?: string; redact?: (t: string) => string } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-hist-");
  const scripted = createScriptedModels({ provider: "hist-test", modelId: "test" });
  let history!: KuloConversationHistory;
  const [hExt, sExt, reg] = [createHistoryToolsExtension(() => history), createToolSearchExtension(), createRegistry()];
  reg.install(hExt);
  reg.install(sExt);
  const raw = await openNodeSqliteStorage(path.join(dir, "durable.sqlite"));
  const harness = await Harness.open(
    opts.redact ? wrapRedactedStorage(raw, opts.redact) : raw,
    { models: scripted.models, registry: reg, settings: { compaction: { enabled: false } } }, ctx,
  );
  registerCleanup(() => harness.close(ctx));
  const root = await harness.root(ctx, { agent: { model: { provider: "hist-test", modelId: "test" }, extensions: [hExt, sExt] } });
  await harness.commit(async (t) => ensureDefaultRootTopic(await t.doc(KuloStateDoc)), ctx);
  history = new KuloConversationHistory({ harness, stateDir: dir });
  registerCleanup(() => history.close());
  const rootId = Number(root.id);
  const add = async (entry: EntryDraft, conv: Conversation = root) => {
    await (await conv.submit({ type: "write", entry }, ctx)).wait(ctx);
    return Number((await conv.entries({}, 1, undefined, ctx)).items[0]!.id);
  };
  const addU = (content: string, timestamp = 1000, conv: Conversation = root) =>
    add({ kind: UserEntry.kind, model: [{ role: "user", content, timestamp }] }, conv);
  const srch = (query: string, extra: Record<string, unknown> = {}, cid = rootId) => history.search(cid, { query, ...extra });
  const ids = async (query: string, extra: Record<string, unknown> = {}, cid = rootId) =>
    (await srch(query, extra, cid)).matches.map((m) => m.entryId);
  const rd = (entryId: number, extra: Record<string, unknown> = {}, cid = rootId) => history.read(cid, { entryId, ...extra });
  const tx = (fn: (st: any, pr: any) => void) =>
    harness.commit(async (t) => fn(await t.doc(KuloStateDoc), await t.doc(KuloProjectsDoc)), ctx);
  const topic = async (title: string, projectId?: string) => {
    const conv = await harness.createConversation({
      ownership: { kind: "ownerless" }, agent: { model: { provider: "hist-test", modelId: "test" }, extensions: [hExt] },
    }, ctx);
    const rec = makeTopicSummary("topic-" + conv.id, {
      conversationId: Number(conv.id), title, projectId: projectId ?? null, createdAt: 1, updatedAt: 1,
    });
    await tx((st) => {
      st.topics[rec.id] = rec;
      st.conversationToTopic[String(conv.id)] = rec.id;
    });
    return { conv, rec, id: Number(conv.id) };
  };
  return { dir, harness, root, rootId, history, scripted, add, addU, srch, ids, rd, tx, topic };
}

async function queryFx(stateDir?: string) {
  const f = await createHubFixture({
    prefix: "kulo-qry-", modelId: "query-test", enableLocalEnv: true, http: true,
    config: { ...(stateDir ? { stateDir } : {}), workerEnvIds: [] },
  });
  const { hub } = f;
  const root = hub.rootConversation.id;
  const put = async (kind: unknown, draft: Record<string, unknown>, cid: ConversationId = root) =>
    Number((await hub.harness.commit((t) => t.appendEntry(kind as never, cid, draft as never), ctx)).id);
  const user = (content: string, cid: ConversationId = root) =>
    put(UserEntry, { model: [{ role: "user", content, timestamp: Date.now() }] }, cid);
  const pub = (text: string, cid: ConversationId = root, assets: ChatAttachment[] = []) =>
    put(ContentPublicationEntry, { data: pubData(text, assets) }, cid);
  const fill = (n: number, cid: ConversationId = root) => hub.harness.commit(async (t) => {
    for (let i = 0; i < n; i++) await t.appendEntry(UserEntry, cid, { model: [{ role: "user", content: `后续 ${i}`, timestamp: Date.now() }] });
  }, ctx);
  const upload = (
    name: string,
    o: { cid?: ConversationId; ownerId?: string; bind?: boolean; mimeType?: string; bytes?: Buffer; presentation?: "voice" } = {},
  ) => {
    const a = hub.uploads.saveUpload({
      name, mimeType: o.mimeType ?? "text/plain", bytes: o.bytes ?? Buffer.from("ex"),
      ownerId: o.ownerId ?? "local", ...(o.presentation ? { presentation: o.presentation } : {}),
    });
    if (o.bind !== false) hub.uploads.bindAttachments([a], `conversation:${Number(o.cid ?? root)}`, o.ownerId ?? "local");
    return a;
  };
  const get = <T = unknown>(p: string, o?: { token?: string | null }) => f.api!.get<T>(p, o);
  const sq = (query: string, extra: Record<string, unknown> = {}) => hub.searchConversations({ query, ...extra });
  const hit = async (q: string) => (await sq(q)).items[0]?.messageId;
  const emptySq = async (...qs: string[]) => {
    for (const q of qs) expect((await sq(q)).items, q).toEqual([]);
  };
  const apiS = (qs: string) => get<ConversationSearchPage>(`/api/conversations/search?${qs}`);
  const checkSt = async (status: number, paths: string[], o?: { token?: string | null }) => {
    for (const p of paths) expect((await get(p, o)).status, p).toBe(status);
  };
  return { ...f, hub, get, root, put, user, pub, fill, upload, sq, hit, emptySq, apiS, checkSt };
}

describe("complete conversation history", () => {
  it("compacted history, tool output pagination, CJK/keyword/date cursors", async () => {
    const f = await histFx();
    const first = await f.addU("协议端口 43127，方案乙否决");
    for (let i = 0; i < 125; i++) await f.addU("日常 " + i, 2000 + i);
    const recent = await f.addU("最近工作", 5000);
    await f.add({
      kind: CompactionEntry.kind, head: recent as EntryId, data: { reason: "manual" },
      model: [{ role: "user", content: "已总结", timestamp: 6000 }],
    });
    expect(JSON.stringify((await f.root.context(ctx)).messages)).not.toContain("43127");
    eq((await f.srch("协议端口")).matches, [
      expect.objectContaining({ entryId: first, conversationId: f.rootId, historical: true, role: "user" }),
    ]);
    expect((await f.rd(first)).text).toContain("43127");

    const longText = "输出\n" + "日志 ".repeat(1100) + "\n原值 0.003125\n末";
    const tId = await f.add({ kind: ToolResultEntry.kind, data: { diagnostics: [] }, ...tRes("read", longText, "r-src") });
    expect((await f.srch("0.003125", { maxChars: 240 })).matches[0]?.excerpt).toContain("0.003125");
    let combined = "";
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const p = await f.rd(tId, { offset, limit: 300 });
      mo(p, { historical: true, entryId: tId, role: "tool_result", totalLength: longText.length });
      expect(p.text.length).toBeLessThanOrEqual(300);
      combined += p.text;
      offset = p.nextOffset;
    }
    is(combined, longText);
    await rej(f.rd(tId, { offset: longText.length + 1 }), "invalid_history_offset");

    const cjk = await f.topic("CJK");
    const ids: number[] = [];
    for (let i = 0; i < 7; i++) ids.push(await f.addU("任务 alpha " + i, 1000 + i * 1000, cjk.conv));
    await f.addU("仅 alpha", 9000, cjk.conv);
    const seen = await collectPages(async (cursor) => {
      const p = await f.srch("任务 alpha", { mode: "keywords", after: 2000, before: 7000, limit: 2, cursor }, cjk.id);
      return { items: p.matches.map((m) => m.entryId), nextCursor: p.nextCursor };
    });
    eq([seen, new Set(seen).size], [ids.slice(1, 6).reverse(), seen.length]);
    expect((await f.srch("任务", { maxChars: 15 }, cjk.id)).matches.map((m) => m.excerpt).join("").length).toBeLessThanOrEqual(15);
    await rej(f.srch("任务", { cursor: "bad" }, cjk.id), "invalid_history_cursor");
    await rej(f.srch("任务", { after: 7000, before: 2000 }, cjk.id), "invalid_history_input");
    eq(await f.ids('" OR *', {}, cjk.id), []);
  });

  it("cursor reopen persistence, project/caller/redaction/media/tool boundaries", async () => {
    const f = await histFx();
    const first = await f.addU("原始决定 0.0625");
    const before = await f.srch("0.0625");
    await f.history.close();
    const next = await f.addU("新增决定");
    const calls: Array<{ minEntryId?: EntryId; order?: string }> = [];
    const eSpy = spyEntries(f.root, (a) => calls.push(a[0]));
    const reHist = new KuloConversationHistory({ harness: f.harness, stateDir: f.dir });
    registerCleanup(() => reHist.close());
    eq((await reHist.search(f.rootId, { query: "决定" })).matches.map((m) => m.entryId), [next, first]);
    expect(calls.filter((q) => q.order === "ascending")).toMatchObject([{ minEntryId: first + 1 }]);
    calls.length = 0;
    await reHist.search(f.rootId, { query: "决定" });
    eq(calls.filter((q) => q.order === "ascending"), []);
    eSpy.mockRestore();
    await reHist.close();
    await f.harness.close(ctx);

    const fRe = await histFx({ dir: f.dir });
    eq([fRe.rootId, (await fRe.srch("0.0625")).matches], [f.rootId, before.matches]);
    expect((await fRe.rd(first)).text).toContain("0.0625");
    await fRe.addU("恢复后新增 0.0625");
    is((await fRe.ids("0.0625")).length, 2);

    await fRe.tx((_st, pr) => {
      for (const id of ["p-a", "p-b"]) {
        pr.projects[id] = {
          id, name: id, deviceId: "local", workspaceDir: "/p/" + id, directoryId: id,
          revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
        };
      }
    });
    const [a, sib, oth] = await Promise.all([fRe.topic("A", "p-a"), fRe.topic("Sib", "p-a"), fRe.topic("Oth", "p-b")]);
    const local = await fRe.addU("同词：本会话", 1000, a.conv);
    const shared = await fRe.addU("同词：同项目", 1000, sib.conv);
    const foreign = await fRe.addU("同词：他项目", 1000, oth.conv);
    eq([await fRe.ids("同词", {}, a.id), await fRe.ids("同词", { scope: "project" }, a.id)], [[local], [shared, local]]);
    expect((await fRe.rd(shared, { conversationId: sib.id }, a.id)).text).toContain("同项目");
    await rej(fRe.rd(foreign, { conversationId: oth.id }, a.id), "history_forbidden");
    const p1 = await fRe.srch("同词", { scope: "project", limit: 1 }, a.id);
    await fRe.tx((st) => {
      st.topics[sib.rec.id].projectId = "p-b";
    });
    eq(await fRe.ids("同词", { scope: "project" }, a.id), [local]);
    await rej(fRe.srch("同词", { scope: "project", cursor: p1.nextCursor }, a.id), "history_cursor_changed");
    await rej(fRe.rd(shared, { conversationId: sib.id }, a.id), "history_forbidden");

    const del = await fRe.topic("删");
    const delE = await fRe.addU("不可见", 1000, del.conv);
    await fRe.srch("不可见", {}, del.id);
    const wk = await fRe.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    const setC = await fRe.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await fRe.tx((st, pr) => {
      pr.projects["p-a"].deletedAt = 10;
      st.topics[del.rec.id].deletedAt = 20;
      st.conversationToTicket[String(wk.id)] = "w-priv";
    });
    for (const p of [fRe.srch("同词", {}, a.id), fRe.rd(delE, {}, del.id), fRe.srch("x", {}, Number(wk.id)), fRe.srch("x", {}, Number(setC.id))]) {
      await rej(p, "history_forbidden");
    }
    const sysE = await fRe.add({ kind: "pi.system", model: [{ role: "system", content: "系统规则", timestamp: 1 }] });
    await fRe.add({ kind: "kulo.memory-context", model: [{ role: "user", content: "私有召回", timestamp: 2 }] });
    eq(await fRe.ids("系统规则"), []);
    await rej(fRe.rd(sysE), "history_not_found");

    const voice = await fRe.add({ kind: VoiceTranscriptEntry.kind, data: { callId: "c1", role: "user", text: "准确阈值", createdAt: 1200 } });
    const pub = await fRe.add({
      kind: ContentPublicationEntry.kind,
      data: { parts: [{ partId: "p1", type: "markdown", text: "最终决定" }], fallbackText: "备", createdAt: 1300 },
    });
    const att = await fRe.add({
      kind: KuloUserEntry.kind,
      data: kUser("查附件", [{ id: "att_123", name: "参数原稿.txt", kind: "file", mimeType: "text/plain", size: 5 }]),
      model: [{ role: "user", content: "查附件", timestamp: 1400 }],
    });
    for (const [q, id] of [["准确阈值", voice], ["最终决定", pub], ["参数原稿", att]] as const) is((await fRe.ids(q))[0], id);
    eq((await fRe.rd(att)).attachments, [{ id: "att_123", name: "参数原稿.txt" }]);

    const orig = await fRe.addU("早期端口 51891");
    fRe.scripted.setHandlers({
      fallback: [
        toolTurn("tool_search", { query: "kulo_history_search kulo_history_read", limit: 5 }),
        toolTurn("kulo_history_search", { query: "51891" }),
        toolTurn("kulo_history_read", { entry_id: orig }),
        textTurn("已确认"),
      ],
    });
    await (await fRe.root.submit({ type: "input", content: "回查" }, ctx)).wait(ctx);
    await fRe.root.waitForIdle(ctx);
    const res = (await fRe.root.entries({}, 20, undefined, ctx)).items
      .filter(ToolResultEntry.is).map((e) => e.model?.[0])
      .filter((m) => m?.role === "toolResult" && m.toolName !== "tool_search");
    is(res.length, 2);
    const payloads = res.map((m) => JSON.parse(m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")));
    mo(payloads.find((v) => typeof v.text === "string"), { historical: true, entryId: orig });
    mo(payloads.find((v) => Array.isArray(v.matches)).matches[0], { historical: true, entryId: orig });
    expect(JSON.stringify(res)).toContain("51891");
    is(res.every((m) => !m.isError), true);

    let hides = false;
    const sec = "synthetic-sensitive-value";
    const fr = await histFx({ redact: (t) => (hides ? t.replaceAll(sec, "[REDACTED]") : t) });
    const rId = await fr.addU(`资料 ${sec}`);
    is((await fr.ids(sec)).length, 1);
    hides = true;
    eq(await fr.ids(sec), []);
    const rOut = await fr.rd(rId);
    expect(rOut.text).toContain("[REDACTED]");
    expect(rOut.text).not.toContain(sec);
    const db = new DatabaseSync(path.join(fr.dir, "conversation-history.sqlite"), { readOnly: true });
    try {
      expect(JSON.stringify(db.prepare("SELECT normalized FROM history_entries").all())).not.toContain(sec);
    } finally {
      db.close();
    }
  });
});

describe("user conversation HTTP queries & file indexing", () => {
  it("compacted text, titles, archived topics, deduplicated & non-voice files", async () => {
    const f = await queryFx();
    const { hub } = f;
    const first = await f.user("灯光 2700K");
    await f.fill(270);
    await f.put(CompactionEntry, {
      data: { reason: "manual" }, head: first, model: [{ role: "user", content: "已压缩", timestamp: Date.now() }],
    });
    is((await hub.getTopicView("root")).messages.some((m) => m.id === first), false);
    const r = await f.apiS("q=2700k");
    eq([r.status, r.headers.get("cache-control")], [200, "no-store"]);
    eq(r.data.items, [expect.objectContaining({
      kind: "message", topicId: "root", messageId: first, role: "user", excerpt: expect.stringContaining("2700K"),
    })]);
    const win = await f.get<ConversationMessageWindow>(`/api/topics/root/messages/${first}`);
    mo(win, { status: 200, data: { topicId: "root", messageId: first } });
    eq([win.data.messages.some((m) => m.id === first), win.data.messages.length <= 91], [true, true]);

    const topic = await hub.createTopic("灯光检索");
    await hub.patchTopic(topic.id, { archived: true });
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push(await f.user(`灯光 ${i}`));
    const other = await f.pub("灯光对比", topic.conversationId as ConversationId);
    const found = await collectPages(async (cursor) => {
      const p = await f.apiS(`q=灯光&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      eq([p.status, p.data.items.length <= 2], [200, true]);
      return p.data;
    });
    eq(found.filter((i) => i.kind === "message").map((i) => i.messageId), [other, ...ids.reverse(), first]);
    mo(found.find((i) => i.kind === "topic"), { topicId: topic.id, archived: true });
    is(new Set(found.map((i) => `${i.topicId}:${i.kind}:${i.messageId}`)).size, found.length);
    is((await f.apiS(`q=灯光&topicId=${topic.id}`)).data.items.every((i) => i.topicId === topic.id), true);
    const cur1 = (await f.apiS("q=灯光&limit=1")).data.nextCursor;
    is((await f.apiS(`q=其他&cursor=${cur1}`)).status, 409);
    await hub.deleteTopic(topic.id);
    is((await f.apiS(`q=灯光&cursor=${cur1}`)).status, 409);
    is((await f.apiS("q=灯光")).data.items.every((i) => i.topicId !== topic.id), true);

    const ff = await queryFx();
    const [a1, a2] = [ff.upload("最早.txt"), ff.upload("附件.txt")];
    const priv = ff.upload("私有.txt", { ownerId: "other", bind: false });
    ff.hub.uploads.bindAttachments([priv], "conversation:987654");
    await ff.pub("早期", ff.root, [a1]);
    await ff.fill(240);
    const uId = await ff.put(KuloUserEntry, { data: kUser("查附件", [a2]) });
    const latest = await ff.pub("再引", ff.root, [a1, priv]);
    const fp1 = (await ff.get<ConversationFilesPage>("/api/topics/root/files?limit=1")).data;
    mo(fp1, { total: 2, items: [{ asset: { id: a1.id, name: a1.name }, messageId: latest, role: "assistant" }] });
    expect(fp1.nextCursor).toBeDefined();
    const fp2 = (await ff.get<ConversationFilesPage>(`/api/topics/root/files?limit=1&cursor=${fp1.nextCursor}`)).data;
    mo(fp2, { total: 2, items: [{ asset: { id: a2.id }, messageId: uId, role: "user" }] });
    is(fp2.nextCursor, undefined);
    expect(JSON.stringify([fp1, fp2])).not.toContain(priv.name);
    is((await ff.sq(a1.name)).items.some((i) => i.messageId === latest), true);

    const wav = Buffer.from("RIFF$\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\0\0\0\0", "binary");
    const wOpt = { mimeType: "audio/wav", bytes: wav };
    const [v1, v2, real] = [
      ff.upload("voice-1.wav", { ...wOpt, presentation: "voice" }),
      ff.upload("watch-voice-123.wav", wOpt), ff.upload("podcast-clip.wav", wOpt),
    ];
    await ff.put(KuloUserEntry, { data: kUser("", [v1, v2, real]) });
    const fIds = (await ff.hub.listTopicFiles("root")).items.map((i) => i.asset.id);
    eq([fIds.includes(real.id), fIds.includes(v1.id), fIds.includes(v2.id)], [true, false, false]);
  });

  it("hidden/recovery/receipt exclusions, redaction, candidate scan, abort/restart", async () => {
    const f = await queryFx();
    const { hub } = f;
    const hidden = await hub.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "query-test" } } }, ctx,
    );
    await f.user("私有线索", hidden.id);
    const toolId = await f.put(ToolResultEntry, tRes("read", "私有线索", "pr"));
    await f.put(AssistantEntry, asstDraft([{ type: "thinking", thinking: "私有线索" }, fauxText("普通回复")]));
    const delT = await hub.createTopic("失效");
    await f.user("私有线索", delT.conversationId as ConversationId);
    let hiddenRec = 0;
    await hub.harness.commit(async (t) => {
      (await t.doc(KuloStateDoc)).topics![delT.id]!.projectId = "del-p";
      (await t.doc(KuloProjectsDoc)).projects["del-p"] = { id: "del-p", name: "删", deletedAt: Date.now() } as ProjectRecord;
      await t.appendEntry(WorkerRecoveryEntry, f.root, {
        data: { ticketId: "rec", rootTicketId: "rec", startedAt: Date.now(), attempt: 1, runEpoch: 1 },
      });
      for (let i = 0; i < 220; i++) {
        hiddenRec = Number((await t.appendEntry(AssistantEntry, f.root, { model: [textTurn(`隐藏 ${i}`)] })).id);
      }
    }, ctx);
    const hiddenIds = [
      await f.put(KuloUserEntry, { data: kUser("[KULO_WORKER_RELAY] 自动回执", [f.upload("relay-receipt.txt")]) }),
      await f.put(KuloUserEntry, { data: kUser("[KULO_WORKER_WATCHDOG] 自动回执", [f.upload("watchdog-receipt.txt")]) }),
      await f.put(AssistantEntry, asstDraft([{ type: "thinking", thinking: "自动回执" }])),
      await f.put(AssistantEntry, asstDraft([{ type: "toolCall", id: "po", name: "read", arguments: { path: "po.txt" } }])),
      await f.put(ToolResultEntry, tRes("kulo_dispatch", '{"ticket":{"id":"T-h","title":"自动回执"}}', "hd")),
    ];
    await f.emptySq("私有线索", "隐藏", "自动回执", "receipt.txt");
    mo(await hub.listTopicFiles("root"), { total: 0, items: [] });
    await f.checkSt(404, [
      `/api/topics/root/messages/${toolId}`, `/api/topics/${delT.id}/files`,
      `/api/conversations/search?q=私有&topicId=topic-${hidden.id}`, "/api/topics/root/messages/99999999",
      `/api/topics/root/messages/${hiddenRec}`, ...hiddenIds.map((id) => `/api/topics/root/messages/${id}`),
    ]);

    const visFile = f.upload("vis.txt");
    const fileId = await f.pub("", f.root, [visFile]);
    const card = await hub.uiCards.show(
      { title: "交互", actions: [], spec: { root: "t", elements: { t: { type: "Text", props: { text: "内容" } } } } },
      { conversationId: Number(f.root), callId: "vis-ui", topicId: "root" },
    );
    const uiId = await f.put(ContentPublicationEntry, {
      data: { parts: [{ partId: "ui-only", type: "ui", cardId: card.cardId, fallbackText: "" }], fallbackText: "" } as JsonObject,
    });
    for (const [id, part] of [[fileId, { type: "file", assetId: visFile.id }], [uiId, { type: "ui", cardId: card.cardId }]] as const) {
      const m = (await hub.getTopicMessageWindow("root", id)).messages.find((x) => x.id === id);
      mo(m, { role: "assistant", text: "" });
      eq(m?.parts, expect.arrayContaining([expect.objectContaining(part)]));
    }
    mo(await hub.listTopicFiles("root"), { total: 1, items: [{ messageId: fileId, asset: { id: visFile.id } }] });

    const phrase = "protected-original-phrase";
    const redId = await f.user(`约定 ${phrase}`);
    is((await f.sq(phrase)).items.length, 1);
    const baseRed = hub.connectionManager.redact.bind(hub.connectionManager);
    vi.spyOn(hub.connectionManager, "redact").mockImplementation((t) => baseRed(t).replaceAll(phrase, "[已隐藏]"));
    await f.emptySq(phrase);
    expect(JSON.stringify(await hub.getTopicMessageWindow("root", redId))).not.toContain(phrase);

    await f.checkSt(401, ["/api/conversations/search?q=x", "/api/topics/root/files"], { token: null });
    await f.checkSt(400, [
      "/api/conversations/search?q=", "/api/conversations/search?q=x&limit=0",
      "/api/conversations/search?q=x&limit=101", "/api/conversations/search?q=x&cursor=broken",
      "/api/topics/root/messages/1.2", "/api/topics/root/messages/-1",
      "/api/topics/root/files?limit=NaN", "/api/topics/%E0/files",
      "/api/topics/%2F/files", `/api/conversations/search?q=${"a".repeat(257)}`,
    ]);
    await f.emptySq('" OR *');

    const fs2 = await queryFx();
    const old = await fs2.user("薄荷绿 meadow-vellum-73");
    await fs2.fill(1200);
    let readN = 0;
    const spy = spyEntries(fs2.hub.rootConversation, (_a, n) => {
      readN += n;
    });
    is(await fs2.hit("薄荷绿"), old);
    expect(readN).toBeGreaterThanOrEqual(1201);
    readN = 0;
    await fs2.emptySq("无此内容");
    expect(readN).toBeLessThan(20);
    for (const q of ["薄", "薄荷", "薄荷绿"]) is(await fs2.hit(q), old);
    const p1 = await fs2.sq("后续", { limit: 30 });
    readN = 0;
    const p2 = await fs2.sq("后续", { limit: 30, cursor: p1.nextCursor });
    eq([p2.items.length, p2.items.every((i) => i.messageId! < p1.items.at(-1)!.messageId!), readN < 450], [30, true, true]);
    const emoji = await fs2.user("结果🌿");
    is(await fs2.hit("🌿"), emoji);
    fs2.hub.connectionManager.rememberSecrets(["meadow-vellum-73"]);
    await fs2.emptySq("meadow-vellum-73");
    is(await fs2.hit("[已隐藏]"), old);
    spy.mockRestore();

    const t = await fs2.hub.createTopic("暖色旧稿");
    const a = fs2.upload("暖色草案.txt", { bind: false });
    const pubId = await fs2.pub("交付", t.conversationId as ConversationId, [a]);
    mo((await fs2.sq("暖色", { limit: 1 })).items[0], { kind: "topic", topicId: t.id });
    mo(await fs2.hub.listTopicFiles(t.id), { total: 0 });
    await fs2.emptySq(a.name);
    fs2.hub.uploads.bindAttachments([a], `conversation:${t.conversationId}`, "local");
    is(await fs2.hit(a.name), pubId);
    mo(await fs2.hub.listTopicFiles(t.id), { total: 1, items: [{ messageId: pubId }] });
    const oldCur = (await fs2.sq("暖色", { limit: 1 })).nextCursor;
    await fs2.hub.patchTopic(t.id, { title: "冷色新稿" });
    await expect(fs2.sq("暖色", { limit: 1, cursor: oldCur })).rejects.toMatchObject({ status: 409 });
    is((await fs2.sq(a.name)).items[0]?.topicTitle, "冷色新稿");
    await fs2.hub.deleteTopic(t.id);
    await fs2.emptySq(a.name);

    const fAb = await queryFx();
    const keepId = await fAb.user("保留历史");
    await fAb.fill(510);
    const ac = new AbortController();
    const starts: number[] = [];
    const abSpy = spyEntries(fAb.hub.rootConversation, (a) => {
      if (a[0].order === "ascending" && a[0].minEntryId !== undefined) {
        starts.push(Number(a[0].minEntryId));
        if (starts.length === 2) ac.abort(new Error("replaced"));
      }
    });
    await expect(fAb.hub.searchConversations({ query: "新搜索" }, withAbortSignal(ac.signal, ctx))).rejects.toThrow();
    const prevS = starts[0]!;
    starts.length = 0;
    await fAb.sq("新搜索词");
    expect(starts[0]).toBeGreaterThan(prevS);
    abSpy.mockRestore();
    await fAb.close();
    const re = await queryFx(fAb.stateDir);
    is(await re.hit("保留历史"), keepId);
  });
});

describe("chat reply references, durable timestamps, and bounded retention", () => {
  const replyTo: ChatReplyReference = { messageId: 42, role: "assistant", text: "原消息第一行\n原消息第二行" };
  const chatMsg = (requestId: string): Extract<ReliableClientMessage, { type: "chat.send" }> => ({
    type: "chat.send", topicId: "root", requestId, content: "继续说明", replyTo,
  });
  const replyFx = async (respond: ScriptedFn = () => textTurn("收到"), stateDir?: string) => {
    const f = await createHubFixture({
      prefix: "kulo-rep-", modelId: "reply-model", enableLocalEnv: true,
      config: stateDir ? { stateDir } : undefined, respond,
    });
    const deliver = (m: ReliableClientMessage) => f.hub.deliverClientMessage(m);
    const dedup = (m: ReliableClientMessage) => expect(deliver(m)).resolves.toMatchObject({ deduplicated: true });
    const view = () => f.hub.getTopicView("root");
    const detail = (id: string) => f.hub.inspectTicketDetail(id);
    const firstUser = async () => (await view()).messages.find((m) => m.role === "user");
    return { ...f, deliver, dedup, view, detail, firstUser };
  };

  it("reply references, quoting, queues/workers/redaction, durable timestamps", async () => {
    for (const inv of [
      null, [], {}, { ...replyTo, messageId: 1.5 }, { ...replyTo, messageId: Number.MAX_SAFE_INTEGER + 1 },
      { ...replyTo, role: "system_note" }, { ...replyTo, role: ["assistant"] },
      { ...replyTo, text: "  " }, { ...replyTo, text: "x".repeat(8001) },
    ]) expect(() => validateReliableClientMessage({ ...chatMsg("bad"), replyTo: inv } as unknown as ReliableClientMessage)).toThrow();

    const inputs: string[] = [];
    const f = await replyFx((r) => (inputs.push(JSON.stringify(r.messages)), textTurn("收到")));
    await f.deliver(chatMsg("reply-once"));
    await waitForTopicSettled(f.hub, "root", (v) => v.messages.some((m) => m.role === "user"));
    mo(await f.firstUser(), { text: "继续说明", replyTo });
    expect(inputs.join("\n")).toContain("原消息第一行");
    expect(inputs.join("\n")).toContain("回复消息：assistant #42");
    const emptyR = { ...replyTo, text: "" };
    await rej(f.hub.sendUserMessage("new", { replyTo: emptyR }), "invalid_message");
    await rej(f.hub.steerTicket({ ticketId: "m", commandId: "bad", text: "new", replyTo: emptyR }), "invalid_message");
    is((await f.view()).messages.filter((m) => m.role === "user").length, 1);

    const synth = "synthetic-reply-credential";
    const baseR = f.hub.connectionManager.redact.bind(f.hub.connectionManager);
    vi.spyOn(f.hub.connectionManager, "redact").mockImplementation((t) => baseR(t).replaceAll(synth, "[已隐藏]"));
    const prevIn = inputs.length;
    await f.deliver({ ...chatMsg("red-reply"), replyTo: { ...replyTo, text: `原消息 ${synth}` } });
    await waitFor(() => inputs.length > prevIn);
    expect(inputs.slice(prevIn).join("\n")).not.toContain(synth);
    is((await f.view()).messages.find((m) => m.requestId === "red-reply")?.replyTo?.text, "原消息 [已隐藏]");

    const tk = await f.hub.dispatchTicket({
      commandId: "future", title: "稍后", goal: "等待", scope: f.stateDir,
      role: "coder", executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await waitFor(async () => (await f.detail(tk.id)).ticket.waiting?.reason === "time");
    const steer: Extract<ReliableClientMessage, { type: "ticket.steer" }> = {
      type: "ticket.steer", commandId: "parked-reply", ticketId: tk.id, text: "按此推进", replyTo,
    };
    await f.deliver(steer);
    const det = await f.detail(tk.id);
    mo(det.transcript.find((i) => i.replyTo), { text: "【主控补充引导】\n按此推进", replyTo });
    expect(det.ticket.resumePrompt).toContain("原消息第一行");
    expect(det.ticket.resumePrompt).toContain("按此推进");
    await f.dedup(steer);
    is((await f.detail(tk.id)).transcript.filter((i) => i.replyTo).length, 1);
    await f.close();

    const re = await replyFx(undefined, f.stateDir);
    mo(await re.firstUser(), { text: "继续说明", replyTo });
    await re.dedup(chatMsg("reply-once"));
    await rej(re.deliver({ ...chatMsg("reply-once"), replyTo: { ...replyTo, messageId: 43 } }), "request_intent_conflict");
    const pers = await re.detail(tk.id);
    eq(pers.transcript.find((i) => i.replyTo)?.replyTo, replyTo);
    expect(pers.ticket.resumePrompt).toContain("原消息第二行");

    const fq = await replyFx(async (_r, call) => {
      await waitAbort(call.options?.signal);
      return fauxAssistantMessage("", { stopReason: "aborted" });
    });
    await fq.deliver({ type: "chat.send", content: "先处理", requestId: "held-1" });
    const queued = { ...chatMsg("queued-reply"), replyTo: { ...replyTo, messageId: -123 } };
    await fq.deliver(queued);
    const qMsg = await waitFor(async () => (await fq.view()).messages.find((m) => m.requestId === "queued-reply"));
    mo(qMsg, { text: queued.content, replyTo: queued.replyTo, delivery: "queued" });
    await fq.hub.harness.commit((t) => t.retireDoc(DeliveryReceiptDoc, clientDeliveryIntent(queued)!.key), ctx);
    await rej(fq.deliver({ ...queued, replyTo: { ...queued.replyTo, text: "另一引用" } }), "request_intent_conflict");
    await fq.dedup(queued);

    const relGate = createGate();
    let hitRun = false;
    const wIn: string[] = [];
    const fr = await replyFx(async (r, call) => {
      wIn.push(JSON.stringify(r.messages));
      if (!hitRun) {
        hitRun = true;
        await Promise.race([relGate.promise, waitAbort(call.options?.signal)]);
      }
      return textTurn("已收到");
    });
    const runTk = await fr.hub.dispatchTicket({ commandId: "run", title: "运行", goal: "执行", scope: fr.stateDir, role: "coder" });
    await waitFor(() => hitRun);
    await fr.deliver({ type: "ticket.steer", commandId: "run-reply", ticketId: runTk.id, text: "按原文改", replyTo });
    relGate.resolve();
    const runDet = await waitFor(async () => {
      const d = await fr.detail(runTk.id);
      return d.transcript.find((i) => i.replyTo) && wIn.join("\n").includes("原消息第一行") ? d : null;
    });
    mo(runDet.transcript.find((i) => i.replyTo), { text: "【主控补充引导】\n按原文改", replyTo });

    const tsEntries = [
      { id: 11, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "请求", timestamp: 1794815816477 }] },
      { id: 12, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [fauxText("回复")], timestamp: 1794815816482 }] },
      { id: 21, conversationId: 1, kind: "kulo.content_publication", data: { parts: [], fallbackText: "发布", createdAt: 1794815816490 } },
      { id: 22, conversationId: 1, kind: "kulo.content_publication", data: { parts: [], fallbackText: "早期" } },
    ] as unknown as EntryRecord[];
    eq(extractDisplayMessages(tsEntries).map((m) => m.createdAt), [1794815816477, 1794815816482, 1794815816490, undefined]);
  });

  it("bounds settings snapshots, identity backups, and Skill retention", async () => {
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, ctx);
    registerCleanup(() => h.close(ctx));
    await h.commit((t) => t.doc(KuloSettingsDoc), ctx);
    const doc = structuredClone(await h.snapshot(KuloSettingsDoc, ctx)) as KuloDurableSettings;
    for (let i = 0; i < 45; i++) {
      applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, { agentName: `A${i}`, workbenchName: "W" });
    }
    is(doc.snapshots.length, 40);
    for (let i = 0; i < 55; i++) {
      const tgt = doc.snapshots.at(-1)!;
      rollbackSettingsToSnapshot(doc, tgt.revision, doc.globalRevision);
      eq([doc.presentation.agentName, doc.snapshots.length, doc.snapshots.at(-1)!.revision],
        [tgt.previousState.presentation.agentName, 40, doc.globalRevision]);
    }
    const rev = doc.globalRevision;
    expect(() => rollbackSettingsToSnapshot(doc, doc.snapshots.at(-1)!.revision, rev - 1)).toThrow("变动");
    is(doc.globalRevision, rev);

    const mkId = (retention: ConstructorParameters<typeof KuloIdentityFiles>[1]) => {
      const dir = useTempDir("kulo-id-");
      const id = new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }), retention);
      const save = (expected: string, content: string, summary = "Upd") => id.saveRelationship({ expected, content, summary });
      return { dir, bakDir: path.join(dir, "backups", "identity"), id, save };
    };
    const pinned: string[] = [];
    let prunes = 0;
    const i1 = mkId({ retention: { maxBackups: 3, protectedBackupIds: () => (++prunes, pinned) } });
    const initRel = await i1.id.read("relationship.md");
    is(prunes, 0);
    let saved = await i1.save(initRel.version, "Rev 0", "Init");
    pinned.push(saved.backupId!);
    for (let r = 1; r < 7; r++) saved = await i1.save(saved.version, `Rev ${r}`);
    const baks = fs.readdirSync(i1.bakDir).filter((e) => e.endsWith(".bak"));
    is(baks.length, 3);
    eq(baks, expect.arrayContaining([pinned[0], saved.backupId]));
    is((await i1.id.readBackup("relationship.md", pinned[0]!)).previouslyMissing, true);
    const pBefore = prunes;
    await i1.id.read("relationship.md");
    eq([(await i1.save(saved.version, "Rev 6", "Noop")).unchanged, prunes], [true, pBefore]);
    const [out, notes] = [path.join(i1.dir, "outside.txt"), path.join(i1.bakDir, "user-notes.txt")];
    writeFile(out, "Keep.");
    writeFile(notes, "Unknown.");
    const link = saved.backupId!.replace(/\.[a-f0-9]{32}\.bak$/, `.${"f".repeat(32)}.bak`);
    fs.symlinkSync(out, path.join(i1.bakDir, link));
    expect((await i1.save(saved.version, "Rev 7")).backupId).toBeTruthy();
    eq([fs.lstatSync(path.join(i1.bakDir, link)).isSymbolicLink(), readTxt(out), readTxt(notes)], [true, "Keep.", "Unknown."]);

    const i2 = mkId({ retention: { maxBytes: 6_000 } });
    let exp = (await i2.id.read("relationship.md")).version;
    for (let r = 0; r < 7; r++) exp = (await i2.save(exp, `${r}`.padEnd(2_000, "x"))).version;
    const ents2 = fs.readdirSync(i2.bakDir);
    is(ents2.filter((e) => e.endsWith(".bak")).length, 2);
    expect(ents2.reduce((s, e) => s + fs.statSync(path.join(i2.bakDir, e)).size, 0)).toBeLessThanOrEqual(6_000);

    const skillsFx = async (retention?: KuloSkillsOptions["retention"]) => {
      const dir = useTempDir("kulo-sk-");
      const stateDir = path.join(dir, "state");
      const sh = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, ctx);
      registerCleanup(() => sh.close(ctx));
      const skills = new KuloSkills({ harness: sh, stateDir, retention });
      await skills.initialize();
      const src = path.join(dir, "src");
      const write = (r: number) => writeFile(path.join(src, "SKILL.md"), `---\nname: retained-example\ndescription: W.\n---\nRevision ${r}\n`);
      write(0);
      const rec = (await skills.manage({ action: "import", source: src, commandId: "import" })).skills.find((e) => e.source === "local")!;
      const v0 = rec.version;
      const updateTo = async (n: number) => {
        for (let r = 1; r < n; r++) {
          write(r);
          await skills.manage({ action: "update", id: rec.id, commandId: `u-${r}` });
        }
      };
      const act = (action: "disable" | "enable" | "rollback", commandId: string) => skills.manage({ action, id: rec.id, commandId });
      const verDir = (ver: string) => path.join(stateDir, "skills", "packages", rec.id, ver);
      const read = (ver?: string) => skills.read(rec.id, "SKILL.md", "worker", ver);
      const snap = async () => (await sh.snapshot(KuloSkillsDoc, ctx))!.skills[rec.id]!;
      return { dir, stateDir, sh, skills, rec, v0, v0Dir: verDir(v0), write, updateTo, act, verDir, read, snap };
    };

    const f1 = await skillsFx({ maxVersionsPerSkill: 3 });
    const rel = f1.skills.retainVersion(f1.rec.id, f1.v0);
    await f1.updateTo(7);
    expect(await f1.read(f1.v0)).toContain("Revision 0");
    is(Object.keys((await f1.snap()).versions).length, 4);
    rel();
    rel();
    await f1.act("disable", "dis");
    const cl = await f1.snap();
    eq([fs.existsSync(f1.v0Dir), Object.keys(cl.versions).length, cl.order.includes(f1.v0)], [false, 3, false]);
    await f1.act("enable", "en");
    await rej(f1.read(f1.v0), "skill_version_not_found");
    const rb = await f1.act("rollback", "rb");
    expect(await f1.read()).toContain("Revision 5");
    is(rb.skills.find((e) => e.id === f1.rec.id)?.enabled, true);

    const f2 = await skillsFx({ maxVersionsPerSkill: 4 });
    const [v0Notes, out2] = [path.join(f2.v0Dir, "user-notes.txt"), path.join(f2.dir, "outside")];
    const outKeep = path.join(out2, "keep.txt");
    writeFile(v0Notes, "Keep unknown.");
    writeFile(outKeep, "Keep outside.");
    const unk = "f".repeat(64);
    fs.symlinkSync(out2, f2.verDir(unk));
    await f2.updateTo(6);
    const s2 = await f2.snap();
    eq([s2.versions[f2.v0], Boolean(s2.retired?.[f2.v0]), fs.lstatSync(f2.verDir(unk)).isSymbolicLink()], [undefined, true, true]);
    eq([readTxt(v0Notes), readTxt(outKeep)], ["Keep unknown.", "Keep outside."]);

    const f3 = await skillsFx({ maxVersionsPerSkill: 3 });
    await rej(f3.skills.readBytes(f3.rec.id, "missing.md", "worker", f3.v0), "skill_resource_not_found");
    await f3.updateTo(5);
    is(fs.existsSync(f3.v0Dir), false);

    const refs: Array<{ id: string; version: string }> = [];
    let evts = 0;
    const f4 = await skillsFx({ maxVersionsPerSkill: 3, protectedVersions: () => (++evts, refs) });
    refs.push({ id: f4.rec.id, version: f4.v0 });
    await f4.updateTo(5);
    evts = 0;
    await Promise.all([f4.skills.snapshot(), f4.skills.catalog("worker"), f4.read(), f4.skills.initialize()]);
    is(evts, 0);
    expect(await f4.read(f4.v0)).toContain("Revision 0");

    const f5 = await skillsFx();
    const st5 = (await f5.sh.snapshot(KuloSkillsDoc, ctx))!;
    const used = Object.values(st5.skills).flatMap((sk) => Object.values(sk.versions))
      .flatMap((v) => Object.values(v.files)).reduce((s, fl) => s + fl.size, 0);
    const lim = new KuloSkills({ harness: f5.sh, stateDir: f5.stateDir, retention: { maxTotalBytes: used + 1 } });
    await lim.initialize();
    const before = await lim.snapshot();
    f5.write(1);
    await rej(lim.manage({ action: "update", id: f5.rec.id, commandId: "big" }), "skill_history_full");
    eq([await lim.snapshot(), fs.readdirSync(path.dirname(f5.v0Dir))], [before, [f5.v0]]);
    expect(await lim.read(f5.rec.id, "SKILL.md", "worker")).toContain("Revision 0");
  });
});

describe("Side Question (/btw) protocol & Hub integration", () => {
  type SqRes = { sideQuestion: { record: { id: string; userTurnCount: number } } | null };
  const sideHub = (replies: string[], opts: { capture?: TranscriptContext[]; http?: boolean } = {}) => {
    let i = 0;
    return createHubFixture({
      prefix: "kulo-sq-", http: opts.http,
      respond: (req) => {
        if (extractSystemText(req).includes("working-memory ledger entries")) return textTurn('{"items":[]}');
        opts.capture?.push(structuredClone(req));
        return textTurn(replies[i++] ?? `r#${i}`);
      },
    });
  };
  const chatWait = async (f: HubFixture, topicId: string, text: string, reply: string) => {
    await sendAndWait(f.hub, text, { topicId });
    await waitForTopicSettled(f.hub, topicId, (v) => v.messages.some((m) => m.text.includes(reply)));
  };
  const waitSide = (f: HubFixture, topicId: string, reply: string) => waitFor(async () => {
    const v = await f.hub.sideQuestions.getActiveSideQuestion(topicId, ctx);
    return v && !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes(reply)) ? v : null;
  });
  const makeSvc = (f: HubFixture, extra: { now?: () => number; isArchivingRoot?: () => boolean } = {}) =>
    new SideQuestionService({
      harness: f.hub.harness, redactionExt: { name: "test-noop" }, isArchivingRoot: extra.isArchivingRoot ?? (() => false),
      runtimeGates: {
        isClosed: () => false, isRecovering: () => false, isHandoverBarrierActive: () => false,
        resumeIfNotRecovering: () => f.hub.harness.resume(),
      },
      resolveOrchestratorAgent: () => ({ model: { provider: "openai", modelId: "test-model" }, thinkingLevel: "off" }),
      redact: (t) => f.hub.connectionManager.redact(t), ...extra,
    });
  const mkEntry = (id: number, kind: string, model?: unknown[]) =>
    ({ id: id as EntryId, conversationId: 1 as ConversationId, kind, data: {}, ...(model ? { model } : {}) }) as unknown as EntryRecord;

  it("parses /btw, picks safe fork boundaries, forks safely across topics, isolates zero-tool runs", async () => {
    for (const [inp, exp] of [
      ["/btw 这个公式怎么推导？", { matched: true, question: "这个公式怎么推导？" }],
      ["  /BTW\t解释一下", { matched: true, question: "解释一下" }],
      ["/btw ", { matched: true, question: "" }], ["/btw", { matched: true, question: "" }],
      ["/btwfoo bar", { matched: false }], ["hello /btw world", { matched: false }],
    ] as Array<[string, unknown]>) eq(parseBtwCommand(inp), exp);
    eq([formatSideQuestionInsertDraft("结论1\n结论2"), formatSideQuestionInsertDraft("结论", "原草稿")],
      ["> 结论1\n> 结论2\n\n", "原草稿\n\n> 结论\n\n"]);
    const u10 = mkEntry(10, UserEntry.kind, [{ role: "user", content: "hi" }]);
    const s11 = mkEntry(11, AssistantEntry.kind, [{ role: "assistant", stopReason: "stop", content: [fauxText("ok")] }]);
    const t12 = mkEntry(12, AssistantEntry.kind, [{
      role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }, { type: "toolCall", id: "c2", name: "bash", arguments: {} }],
    }]);
    const r13 = mkEntry(13, ToolResultEntry.kind, [{ role: "toolResult", toolCallId: "c1", content: [fauxText("c1")] }]);
    const r14 = mkEntry(14, ToolResultEntry.kind, [{ role: "toolResult", toolCallId: "c2", content: [fauxText("c2")] }]);
    const a15 = mkEntry(15, AssistantEntry.kind, [{ role: "assistant", stopReason: "aborted", content: [] }]);
    for (const [list, exp] of [
      [[t12, s11, u10], 11], [[r13, t12, s11, u10], 11], [[r14, r13, t12, s11, u10], 14],
      [[a15, s11, u10], 11], [[], undefined], [[mkEntry(1, "pi.system")], undefined],
    ] as Array<[EntryRecord[], number | undefined]>) is(selectSafeForkBoundaryFromDescending(list), exp);

    const cap: TranscriptContext[] = [];
    const f = await sideHub(["主答A", "B答1", "主答B", "B答2", "支线只读答", "空父答"], { capture: cap });
    const { hub } = f;
    const sq = hub.sideQuestions;
    const topicB = await hub.createTopic("B", ctx);
    for (const [tid, q, a] of [
      ["root", "主问A", "主答A"], [topicB.id, "B问1", "B答1"], ["root", "主问B", "主答B"], [topicB.id, "B问2", "B答2"],
    ] as const) await chatWait(f, tid, q, a);
    const bound = await findSafeForkBoundary(hub.rootConversation, ctx);
    expect(bound).toBeDefined();
    await hub.harness.commit(
      (t) => t.appendEntry(hub.rootConversation.id, { kind: AssistantEntry.kind, data: {}, model: [toolTurn("read", {}, "u1")] }), ctx,
    );
    const rootCount = (await hub.getTopicView("root", ctx)).messages.length;
    const wmBefore = await hub.harness.snapshot(KuloWorkingMemoryDoc, ctx);
    const created = await sq.createSideQuestion("root", { question: "总结主问B", quoteSnippet: "主答B" }, ctx);
    mo(created, {
      remainingTurns: SIDE_QUESTION_MAX_USER_TURNS - 1,
      record: { forkedAtEntryId: Number(bound), parentTopicId: "root", userTurnCount: 1 },
    });
    eq((await waitSide(f, "root", "支线只读答")).messages.map((m) => m.role), ["user", "assistant"]);
    const sideId = created.record.conversationId as ConversationId;
    const sideConv = (await hub.harness.conversation(sideId, ctx))!;
    const agent = await sideConv.agent(ctx);
    eq([agent.tools, agent.maxTurns, agent.cwd, agent.modelTools ?? []], [[], 1, undefined, []]);
    const lastReq = cap.at(-1)!;
    eq(getCurrentTools(lastReq.messages), []);
    const sys = getCurrentSystemPrompt(lastReq.messages);
    eq([sys.includes("Zero tools are available"), sys.includes("主答B"), JSON.stringify(lastReq.messages).includes("主问B")], [true, true, true]);
    const st = await hub.harness.snapshot(KuloStateDoc, ctx);
    eq([
      isOrchestratorConversation(sideConv.id, st), st?.conversationToTopic?.[String(sideId)],
      (await hub.getTopicView("root", ctx)).messages.length, await hub.harness.snapshot(KuloWorkingMemoryDoc, ctx),
    ], [false, undefined, rootCount, wmBefore]);

    const empty = await hub.createTopic("Empty", ctx);
    const pConv = (await hub.harness.conversation(empty.conversationId as ConversationId, ctx))!;
    is(await findSafeForkBoundary(pConv, ctx), undefined);
    const blank = await sq.createSideQuestion(empty.id, { quoteSnippet: "引文", question: "解释" }, ctx);
    eq([blank.record.forkedAtEntryId, blank.record.quoteSnippet], [undefined, "引文"]);
    is((await waitSide(f, empty.id, "空父答")).messages.some((m) => m.text.includes("空父答")), true);
  });

  it("single-active, 12-turn limit, TTL, secret redaction, lifecycle closure, HTTP endpoints", async () => {
    const f = await sideHub(["http-1", "http-2", ...Array.from({ length: 20 }, (_, i) => `r-${i + 1}`), "main-reply"], { http: true });
    const { hub } = f;
    const sq = hub.sideQuestions;
    const hdr = { headers: { origin: f.server!.url } };
    const sqDoc = () => hub.harness.snapshot(SideQuestionsDoc, ctx);
    const sqGet = () => f.api!.get<SqRes>("/api/topics/root/side-questions/active", hdr);
    const expectOffline = async (topicId: string, sqId: string, status: string) =>
      eq([await sq.getActiveSideQuestion(topicId, ctx), (await sqDoc())?.records[sqId]?.status], [null, status]);

    mo(await sqGet(), { status: 200, data: { sideQuestion: null } });
    const cRes = await f.api!.post<SqRes>("/api/topics/root/side-questions", { question: "q1", quoteSnippet: "qt" }, hdr);
    const created = cRes.data.sideQuestion!;
    eq([cRes.status, created.record.userTurnCount], [200, 1]);
    mo(await sqGet(), { status: 200, data: { sideQuestion: { record: { id: created.record.id } } } });
    const enc = encodeURIComponent(created.record.id);
    mo(await f.api!.post<SqRes>(`/api/side-questions/${enc}/messages`, { question: "q2" }, hdr),
      { status: 200, data: { sideQuestion: { record: { userTurnCount: 2 } } } });
    mo(await f.api!.del(`/api/side-questions/${enc}`, undefined, hdr),
      { status: 200, data: { closed: true, id: created.record.id, status: "closed" } });
    eq((await sqGet()).data, { sideQuestion: null });

    const s1 = await sq.createSideQuestion("root", { title: "s1" }, ctx);
    const s2 = await sq.createSideQuestion("root", { title: "s2" }, ctx);
    expect(s2.record.id).not.toBe(s1.record.id);
    is((await sq.getActiveSideQuestion("root", ctx))?.record.id, s2.record.id);
    mo(await sqDoc(), { records: { [s1.record.id]: { status: "closed" } }, activeByTopic: { root: s2.record.id } });
    for (let t = 1; t <= SIDE_QUESTION_MAX_USER_TURNS; t++) {
      const req = { question: `q#${t}`, requestId: `turn-${t}` };
      is((await sq.sendMessage(s2.record.id, req, ctx)).record.userTurnCount, t);
      if (t === 1) is((await sq.sendMessage(s2.record.id, req, ctx)).record.userTurnCount, 1);
    }
    mo(await sq.getSideQuestion(s2.record.id, ctx), { remainingTurns: 0, limitReached: true });
    await rej(sq.sendMessage(s2.record.id, { question: "q#13", requestId: "turn-13" }, ctx), "side_question_turn_limit_reached", 409);

    let now = 1_770_000_000_000;
    const ttlSvc = makeSvc(f, { now: () => now });
    const ttlSq = await ttlSvc.createSideQuestion("root", { title: "ttl" }, ctx);
    is(ttlSq.record.expiresAt, now + SIDE_QUESTION_TTL_MS);
    now += SIDE_QUESTION_TTL_MS - 1_000;
    is((await ttlSvc.getActiveSideQuestion("root", ctx))?.record.id, ttlSq.record.id);
    now += 2_000;
    await rej(ttlSvc.sendMessage(ttlSq.record.id, { question: "late" }, ctx), "side_question_expired", 410);
    const expDoc = await sqDoc();
    eq([expDoc?.activeByTopic.root, expDoc?.records[ttlSq.record.id], await ttlSvc.getActiveSideQuestion("root", ctx)],
      [undefined, undefined, null]);

    const [vaultSec, keySec] = ["KULO_VAULT_SENTINEL_SECRET_774411", "sk-proj-sentinel0123456789abcdefABCDEF012345"];
    hub.connectionManager.rememberSecrets([vaultSec]);
    const red = await sq.createSideQuestion("root", {
      title: `check ${vaultSec} ${keySec}`, quoteSnippet: `Bearer ${keySec}\nVault=${vaultSec}`,
    }, ctx);
    const rawDoc = JSON.stringify([await sqDoc(), red.record.title, red.record.quoteSnippet]);
    for (const sec of [vaultSec, keySec]) expect(rawDoc).not.toContain(sec);

    let archiving = true;
    const gated = makeSvc(f, { isArchivingRoot: () => archiving });
    await rej(gated.createSideQuestion("root", { title: "blk" }, ctx), "main_archive_in_progress", 409);
    archiving = false;
    await chatWait(f, "root", "before-archive", "r-");
    const rootSq = await sq.createSideQuestion("root", { title: "root-sq" }, ctx);
    is((await hub.archiveMainConversation({ expectedConversationId: Number(hub.rootConversation.id) }, ctx)).archived, true);
    await expectOffline("root", rootSq.record.id, "closed");

    for (const [name, act] of [
      ["ArchT", (tid: string) => hub.patchTopic(tid, { archived: true }, ctx)],
      ["DelT", (tid: string) => hub.deleteTopic(tid, ctx)],
    ] as const) {
      const t = await hub.createTopic(name, ctx);
      const s = await sq.createSideQuestion(t.id, { title: name }, ctx);
      await act(t.id);
      await expectOffline(t.id, s.record.id, "closed");
    }
    const sqF = await sq.createSideQuestion("root", { title: "failover" }, ctx);
    is(await sq.interruptActiveOnFailover(ctx), 1);
    await expectOffline("root", sqF.record.id, "interrupted");
  });
});

const DAY = 86_400_000;
const TITLE_SYS = "Generate a concise noun-phrase title for this Kulo conversation";
const isTitle = (r: TranscriptContext) => extractSystemText(r).includes(TITLE_SYS);

async function titleHubFx(opts: HubFixtureOptions & { stateDir?: string } = {}) {
  const { stateDir, ...rest } = opts;
  const f = await createHubFixture({
    prefix: "kulo-top-", provider: "title-test", modelId: "test", enableLocalEnv: true, ...rest,
    config: { ...(stateDir ? { stateDir } : {}), ...rest.config },
  });
  const topic = async (id: string) => (await f.hub.listTopics()).find((t) => t.id === id);
  const title = async (id: string) => (await topic(id))?.title;
  const job = async (id: string) => (await f.hub.harness.snapshot(KuloStateDoc))?.topicTitles?.[id];
  const commit = (fn: (st: KuloDurableState, tx: any) => Promise<void> | void) =>
    f.hub.harness.commit(async (tx) => fn(await tx.doc(KuloStateDoc), tx), ctx);
  const send = (topicId: string, text: string) => sendAndWait(f.hub, text, { topicId });
  const sendMsg = (topicId: string, text: string) => f.hub.sendUserMessage(text, { topicId });
  const create = (name?: string, o?: { draft?: boolean }) => f.hub.createTopic(name, ctx, undefined, o);
  const waitTitle = (id: string, exp: string) => waitFor(async () => (await title(id)) === exp);
  const waitJob = (id: string, st: string) => waitFor(async () => (await job(id))?.status === st);
  return { ...f, topic, title, job, commit, send, sendMsg, create, waitTitle, waitJob };
}

describe("first-turn topic titles & boundaries", () => {
  it("generates once without worker slots, upgrades draft:true, and persists across restart", async () => {
    let calls = 0;
    let prompt = "";
    const f = await titleHubFx({
      respond: (r) => {
        if (!isTitle(r)) return textTurn("先检查设备连接状态。");
        calls += 1;
        prompt = JSON.stringify(r.messages);
        return textTurn(prompt.includes("巡检") ? '{"title":"定时任务巡检方案"}' : '{"title":"本机设备连接排查"}');
      },
    });
    const updates: string[] = [];
    const t = await f.create();
    f.hub.subscribe({
      onTopics: (ts) => {
        const x = ts.find((i) => i.id === t.id)?.title;
        if (x) updates.push(x);
      },
    });
    await f.send(t.id, "请帮我排查本机设备连接不上Hub的问题");
    await f.waitTitle(t.id, "本机设备连接排查");
    expect(updates).toContain("本机设备连接排查");
    expect(prompt).toContain("请帮我排查本机设备连接不上Hub的问题");
    expect(prompt).toContain("先检查设备连接状态");
    eq((await f.hub.harness.snapshot(KuloStateDoc))?.slots.holders, []);
    is((await f.hub.getTopicView(t.id)).messages.filter((m) => m.role === "assistant").length, 1);
    await f.sendMsg(t.id, "接下来检查网络");
    await waitForTopicSettled(f.hub, t.id);
    is(calls, 1);

    const draft = await f.create("帮我设计定时任务巡检方案", { draft: true });
    mo(draft, { title: "帮我设计定时任务巡检方案", draft: true });
    await f.send(draft.id, "帮我设计定时任务巡检方案");
    await f.waitTitle(draft.id, "定时任务巡检方案");
    is((await f.topic(draft.id))?.draft, undefined);

    await f.close();
    const re = await titleHubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    eq([await re.title(t.id), calls], ["本机设备连接排查", 2]);
  });

  it("preserves manual rename while in flight, cancels late/failed titles on delete/restore, and boots with missing project", async () => {
    const [g1, g2] = [createGate(), createGate()];
    let [inFlight, failCalls] = [0, 0];
    const f = await titleHubFx({
      respond: async (r) => {
        if (!isTitle(r)) return textTurn("先检查连接。");
        const raw = JSON.stringify(r.messages);
        if (raw.includes("手动场景") || raw.includes("迟到场景")) {
          inFlight += 1;
          await (raw.includes("手动场景") ? g1 : g2).promise;
          return textTurn(raw.includes("手动场景") ? '{"title":"不能覆盖手动标题"}' : '{"title":"迟到的标题"}');
        }
        failCalls += 1;
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider unavailable" });
      },
    });
    const [m1, m2, late, fail, orphan] = await Promise.all(Array.from({ length: 5 }, () => f.create()));
    await f.sendMsg(m1.id, "请帮我排查连接 手动场景A");
    await f.sendMsg(m2.id, "请帮我排查连接 手动场景B");
    await f.sendMsg(late.id, "排查设备连接 迟到场景");
    await waitFor(() => inFlight === 3);
    const [fb2, lateFb] = [(await f.title(m2.id))!, (await f.title(late.id))!];
    await f.hub.patchTopic(m1.id, { title: "自定义会话名称" });
    await f.hub.patchTopic(m2.id, { title: fb2 });
    await f.hub.deleteTopic(late.id);
    await f.hub.projects.restoreTopic(late.id);
    g1.resolve();
    g2.resolve();
    await waitFor(async () => !(await f.hub.harness.inspect(ctx)).submissions.length);
    for (const [id, exp] of [[m1.id, "自定义会话名称"], [m2.id, fb2], [late.id, lateFb]] as const) {
      await f.waitJob(id, "cancelled");
      is(await f.title(id), exp);
    }

    await f.sendMsg(fail.id, "排查连接 失败场景");
    await f.waitJob(fail.id, "failed");
    const failFb = (await f.title(fail.id))!;
    await f.hub.deleteTopic(fail.id);
    is((await f.job(fail.id))?.status, "cancelled");
    await f.hub.projects.restoreTopic(fail.id);
    await f.commit((st) => {
      st.topics![orphan.id]!.projectId = "missing-project";
      st.topicTitles![orphan.id] = { status: "pending", fallbackTitle: orphan.title, userText: "排查", attachmentNames: [] };
    });
    await f.close();
    const re = await titleHubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    eq([(await re.job(fail.id))?.status, await re.title(fail.id), failCalls], ["cancelled", failFb, 1]);
    expect(await re.topic(orphan.id)).toBeDefined();
    is((await re.job(orphan.id))?.status, "pending");
  });

  it("handles invalid outputs, skips low-info/named topics, recovers completed title, routes to bg model, and checks bounds", async () => {
    let tCalls = 0;
    const f = await titleHubFx({
      respond: (r) => {
        if (!isTitle(r)) return textTurn("在呢。");
        tCalls += 1;
        return textTurn(JSON.stringify(r.messages).includes("空值") ? '{"title":null}' : "不是JSON");
      },
    });
    for (const text of ["请帮我排查设备连接问题", "请帮我排查设备空值问题"]) {
      const t = await f.create();
      await f.sendMsg(t.id, text);
      await waitFor(async () => (await f.job(t.id))?.status !== "pending");
      is(await f.title(t.id), text);
    }
    const beforeSkip = tCalls;
    for (const [name, text] of [[undefined, "222"], [undefined, "你好"], ["手动名称", "帮我排查设备连接"]] as const) {
      const t = await f.create(name);
      await f.sendMsg(t.id, text);
      await waitForTopicSettled(f.hub, t.id);
      is(await f.title(t.id), name ?? text);
    }
    is(tCalls, beforeSkip);

    const rec = await f.create();
    const tConv = await f.hub.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "title-test", modelId: "test" }, thinkingLevel: "off", extensions: [], tools: [], maxTurns: 1 },
    }, ctx);
    f.scripted!.setHandlers({ respond: () => textTurn('{"title":"恢复设备连接"}') });
    await (await tConv.submit({ type: "input", requestId: `kulo:topic-title:${rec.id}`, content: "生成" }, ctx)).wait(ctx);
    await f.commit((st) => {
      st.topics![rec.id]!.title = "临时标题";
      delete st.topics![rec.id]!.draft;
      st.topicTitles![rec.id] = {
        status: "pending", fallbackTitle: "临时标题", userText: "排查连接",
        attachmentNames: [], assistantText: "检查网络", conversationId: Number(tConv.id),
      };
    });
    await f.close();
    const re = await titleHubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    await re.waitTitle(rec.id, "恢复设备连接");
    is(re.scripted!.calls.length, 0);

    let [mainCalls, bgCalls] = [0, 0];
    const mainSc = createScriptedModels({
      provider: "main-cloud", modelId: "gemini-main",
      respond: (r) => (isTitle(r) ? (++mainCalls, textTurn('{"title":"不该走主模型"}')) : textTurn("这就排查。")),
    });
    const localP = fauxProvider({ provider: "local-bg", models: [{ id: "qwen-local", baseUrl: "http://127.0.0.1:18741/v1" }] });
    localP.setResponses([() => (++bgCalls, textTurn('{"title":"本地模型生成的标题"}'))]);
    mainSc.models.setProvider(localP.provider);
    const bg = await titleHubFx({
      provider: "main-cloud", modelId: "gemini-main", enableLocalEnv: false, models: mainSc.models,
      config: {
        model: {
          defaultProvider: "main-cloud", defaultModel: "gemini-main", thinkingLevel: "off",
          customProviders: [{
            id: "local-bg", name: "Local", api: "openai-completions",
            baseUrl: "http://127.0.0.1:18741/v1", models: [{ id: "qwen-local" }],
          }],
        },
      },
    });
    await bg.hub.configureAssistantBackgroundModel({ mode: "kulo-provider", providerId: "local-bg", modelId: "qwen-local" });
    const bt = await bg.create();
    await bg.send(bt.id, "请帮我排查家里路由器的网络配置问题");
    await bg.waitTitle(bt.id, "本地模型生成的标题");
    eq([bgCalls, mainCalls], [1, 0]);

    const legacy: TopicTitleJob = {
      status: "failed", fallbackTitle: "设备连接", userText: "设备连接", attachmentNames: [], conversationId: 42,
    };
    retryFailedTopicTitle(legacy);
    mo(legacy, { status: "pending", retryCount: 1 });
    is(legacy.conversationId, undefined);
    legacy.status = "failed";
    legacy.conversationId = 43;
    retryFailedTopicTitle(legacy);
    mo(legacy, { status: "failed", retryCount: 1, conversationId: 43 });
    const inv: TopicTitleJob = { ...legacy, retryCount: 0, failure: { code: "invalid_response", message: "Invalid" } };
    retryFailedTopicTitle(inv);
    is(inv.status, "failed");
    is(parseTopicTitle('```json\n{"title":"设备连接排查"}\n```'), "设备连接排查");
    for (const bad of ["直接输出标题", '{"title":true}', '{"title":"一行\\n两行"}', JSON.stringify({ title: "长".repeat(49) })]) {
      expect(() => parseTopicTitle(bad)).toThrow();
    }
    is(createTopicTitleJob("123...", [], "123..."), undefined);
    expect(createTopicTitleJob("", ["shot.png"], "shot.png")).toBeDefined();
    mo(createTopicTitleJob("排查网络问题", [], "排查网络问题", { localOnly: true }), { status: "pending", localOnly: true });
  });
});

describe("native Gemini title thinking & controlled restart retry", () => {
  const sCtx = { module: "machines" as const, hasUnsavedChanges: false, appearance: "dark" as const, clientId: "native-title" };
  const secret = "synthetic-provider-secret-never-log";

  async function nativeFx() {
    const reqs: Array<{ title: boolean; thinking: Record<string, unknown> }> = [];
    let reject: (body: string) => boolean = () => false;
    const srv = await createMockHttpServer((req) => {
      if (req.method === "GET") return { data: [{ id: "gemini-4-hydrogen" }] };
      const p = req.json<{ systemInstruction?: unknown; generationConfig?: { thinkingConfig?: Record<string, unknown> } }>();
      const title = JSON.stringify(p.systemInstruction).includes(TITLE_SYS);
      const thinking = p.generationConfig?.thinkingConfig ?? {};
      reqs.push({ title, thinking });
      if ("thinkingBudget" in thinking || (title && reject(req.text))) {
        return { status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", message: `Thinking budget not supported. ${secret}` } } };
      }
      const text = title ? '{"title":"本机连接排查"}' : "先检查本机连接。";
      const body = `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })}\n\n`;
      return { status: 200, headers: { "content-type": "text/event-stream" }, body };
    });
    const stateDir = useTempDir("kulo-native-title-");
    const prov = "api-native-title";
    const init = {
      config: {
        stateDir, identityDir: path.join(stateDir, "identity"), enableLocalEnv: false, watchdogMinutes: 0, memory: { enabled: false },
        model: {
          defaultProvider: prov, defaultModel: "gemini-4-hydrogen", thinkingLevel: "balanced", gatewayDisabled: true,
          customProviders: [{
            id: prov, name: "Vertex", api: "google-vertex" as const, baseUrl: `${srv.url}/v1`,
            models: [{ id: "gemini-4-hydrogen", reasoning: true, thinkingLevels: [{ id: "balanced", label: "平衡", value: "low" }] }],
          }],
        },
      },
    };
    let hub = await openTestHub(init);
    await hub.setProviderApiKey(prov, "synthetic-local-key");
    registerCleanup(() => hub.close());
    return {
      get hub() { return hub; },
      reqs,
      setReject: (fn: (b: string) => boolean) => { reject = fn; },
      reopen: async () => {
        await hub.close();
        hub = await openTestHub(init);
      },
      tJob: (id: string) => hub.harness.snapshot(KuloStateDoc).then((s) => s?.topicTitles?.[id]),
      sJob: (id: string) => hub.harness.snapshot(SettingsAssistantDoc).then((s) => s?.titleJobs?.[id]),
    };
  }

  it("uses resolved thinking level for topic & settings titles", async () => {
    const f = await nativeFx();
    const t = await f.hub.createTopic();
    await f.hub.sendUserMessage("请排查本机连接问题", { topicId: t.id });
    await f.hub.settingsAssistant.send("请排查本机连接问题", sCtx, "native-s");
    await waitFor(async () => (await f.hub.listTopics()).find((i) => i.id === t.id)?.title === "本机连接排查");
    await waitFor(async () => (await f.hub.settingsAssistant.getSnapshot()).conversations[0]?.title === "本机连接排查");
    is(f.reqs.filter((r) => r.title).length, 2);
    for (const r of f.reqs) {
      mo(r.thinking, { thinkingLevel: "LOW" });
      expect(r.thinking).not.toHaveProperty("thinkingBudget");
    }
  });

  it("diagnoses errors without leaking secrets, retries once on restart, and stops after failed retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await nativeFx();
    f.setReject(() => true);
    const [t1, t2] = await Promise.all([f.hub.createTopic(), f.hub.createTopic()]);
    await f.hub.sendUserMessage("请排查本机连接问题", { topicId: t1.id });
    await f.hub.sendUserMessage("二次重试仍失败的问题", { topicId: t2.id });
    await f.hub.settingsAssistant.send("请排查本机连接问题", sCtx, "native-s");
    const sId = (await f.hub.settingsAssistant.getSnapshot()).topicId!.slice("settings-".length);
    await waitFor(async () =>
      (await f.tJob(t1.id))?.status === "failed" && (await f.tJob(t2.id))?.status === "failed" && (await f.sJob(sId))?.status === "failed",
    );
    const [f1, sf] = [(await f.tJob(t1.id))!, (await f.sJob(sId))!];
    eq([f1.failure?.code, sf.failure?.code], ["thinking_configuration", "thinking_configuration"]);
    expect(JSON.stringify([f1.failure, sf.failure, warn.mock.calls])).not.toContain(secret);

    f.setReject((b) => b.includes("二次重试仍失败的问题"));
    await f.reopen();
    await waitFor(async () =>
      (await f.tJob(t1.id))?.status === "done" && (await f.sJob(sId))?.status === "done"
      && (await f.tJob(t2.id))?.retryCount === 1 && (await f.tJob(t2.id))?.status === "failed",
    );
    const [j1, js] = [(await f.tJob(t1.id))!, (await f.sJob(sId))!];
    expect(j1.conversationId).not.toBe(f1.conversationId);
    expect(js.conversationId).not.toBe(sf.conversationId);
    eq([j1.retryCount, js.retryCount, f.reqs.filter((r) => r.title).length], [1, 1, 6]);

    f.setReject(() => false);
    await f.reopen();
    eq([(await f.tJob(t2.id))?.status, f.reqs.filter((r) => r.title).length], ["failed", 6]);
  });
});

describe("rename tool, WS activity, auto-archive, and preview", () => {
  const rename = async (f: Awaited<ReturnType<typeof titleHubFx>>, id: string, args: Record<string, unknown>, reply = "ok") => {
    f.scripted!.setHandlers({
      orchestrator: [
        toolTurn("tool_search", { query: "kulo_conversation_rename", limit: 3 }),
        toolTurn("kulo_conversation_rename", args),
        textTurn(reply),
      ],
    });
    await f.send(id, "改名");
  };

  it("renames root/topic with broadcast & persistence, cancels auto-titles, rejects empty, and ignores topic_id", async () => {
    const f = await titleHubFx({ enableLocalEnv: false });
    const [other, subT] = await Promise.all([f.create("其他会话"), f.create("原会话")]);
    const updates: string[] = [];
    f.hub.subscribe({ onTopics: (ts) => updates.push(...ts.map((x) => `${x.id}:${x.title}`)) });
    for (const [id, title] of [["root", "  主会话新名  "], [subT.id, "  局域网设备统计  "]] as const) {
      await rename(f, id, { title }, "已修改。");
      is(await f.title(id), title.trim());
      expect(updates).toContain(`${id}:${title.trim()}`);
    }
    is(await f.title(other.id), "其他会话");
    await f.close();

    const re = await titleHubFx({ stateDir: f.stateDir, enableLocalEnv: false });
    eq([await re.title("root"), await re.title(subT.id)], ["主会话新名", "局域网设备统计"]);

    for (const status of ["pending", "failed"] as const) {
      const t = await re.create("局域网设备统计");
      await re.commit((st) => {
        st.topicTitles ??= {};
        st.topicTitles[t.id] = { status, fallbackTitle: t.title, userText: "统计", attachmentNames: [] };
      });
      await rename(re, t.id, { title: t.title }, "保留。");
      eq([(await re.job(t.id))?.status, await re.title(t.id)], ["cancelled", t.title]);
    }
    const empty = await re.create("保留标题");
    await rename(re, empty.id, { title: "   " }, "请提供。");
    is(await re.title(empty.id), "保留标题");
    const conv = (await re.hub.harness.conversation(empty.conversationId as ConversationId, ctx))!;
    expect(JSON.stringify((await conv.entries({}, 50, undefined, ctx)).items.filter(ToolResultEntry.is))).toContain("会话名称无效");

    const cur = await re.create("当前会话");
    await rename(re, cur.id, { title: "新标题", topic_id: other.id });
    is(await re.title(other.id), "其他会话");
  });

  it("broadcasts scoped topic activity over WS and restores unfinished watches after restart", async () => {
    const openWs = async (url: string) => {
      const ws = await connectHubWs(url);
      return { ws, snap: await ws.waitType("hub.snapshot") };
    };
    const waitAct = (ws: Awaited<ReturnType<typeof connectHubWs>>, tid: string, busy: boolean) =>
      ws.waitType("hub.topic_activity", (m) =>
        m.topicId === tid && m.activity.busy === busy && (busy || m.activity.lastAssistantMessageId !== undefined),
      );
    const g = createGate();
    const f = await titleHubFx({
      http: true,
      respond: async () => {
        await g.promise;
        return textTurn("Private completed reply");
      },
    });
    const t = await f.create("Other");
    const { ws: rootWs } = await openWs(f.server!.clientWsUrl);
    await f.sendMsg(t.id, "Private question");
    await waitAct(rootWs, t.id, true);
    g.resolve();
    const done = await waitAct(rootWs, t.id, false);
    expect(JSON.stringify(done)).not.toContain("Private");
    eq(rootWs.messages.filter((m) => (m.type === "hub.messages" || m.type === "hub.live") && m.topicId === t.id), []);
    mo((await openWs(f.server!.clientWsUrl)).snap.topicActivities?.[t.id], { busy: false, lastAssistantMessageId: expect.any(Number) });
    const cur = await openWs(`${f.server!.clientWsUrl}?topic=${encodeURIComponent(t.id)}`);
    is(cur.snap.messages.some((m) => m.text === "Private completed reply"), true);

    const [s1, s2, fin] = [createGate(), createGate(), createGate()];
    const f2 = await titleHubFx({
      respond: async (_r, call) => {
        s1.resolve();
        await waitAbort(call.options?.signal);
        call.options?.signal?.throwIfAborted();
        return textTurn("Interrupted");
      },
    });
    const [idle, active] = await Promise.all([f2.create("Idle"), f2.create("Active")]);
    await f2.sendMsg(active.id, "Continue");
    await s1.promise;
    await f2.close();
    const re = await titleHubFx({
      http: true, stateDir: f2.stateDir,
      respond: async () => {
        s2.resolve();
        await fin.promise;
        return textTurn("Restored reply");
      },
    });
    await s2.promise;
    const snap = await re.hub.getFullClientSnapshot("root");
    eq([snap.topicActivities[active.id]?.busy, snap.topicActivities[idle.id]], [true, undefined]);
    const { ws } = await openWs(re.server!.clientWsUrl);
    fin.resolve();
    await waitAct(ws, active.id, false);
    is((await re.hub.getTopicView(active.id, ctx)).messages.some((m) => m.text === "Restored reply"), true);
  });

  it("validates auto-archive settings, sweeps inactive topics safely, and summarizes previews", async () => {
    const mkDoc = () => {
      const d = KuloSettingsDoc.definition.initial();
      hydrateSettingsFromConfig(d, resolveHubConfig({ enableLocalEnv: false }));
      return d;
    };
    const upd = (d: ReturnType<typeof mkDoc>, rev: number, patch: Record<string, unknown>) =>
      applySettingsBlockUpdate(d, "executor", rev, { ...d.executor, ...patch });
    const doc = mkDoc();
    mo(doc.executor, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    delete doc.executor.autoArchiveEnabled;
    delete doc.executor.autoArchiveDays;
    mo(toPublicSettingsView(doc, "/tmp/id").blocks.executor.value, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    hydrateSettingsFromConfig(doc, resolveHubConfig({ enableLocalEnv: false }));
    mo(doc.executor, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    upd(doc, doc.revisions.executor, { autoArchiveEnabled: false, autoArchiveDays: 30 });
    const { autoArchiveEnabled: _e, autoArchiveDays: _d, ...legacy } = doc.executor;
    applySettingsBlockUpdate(doc, "executor", doc.revisions.executor, { ...legacy, maxConcurrentWorkers: 4 });
    mo(doc.executor, { autoArchiveEnabled: false, autoArchiveDays: 30 });
    expect(() => upd(doc, 1, { autoArchiveDays: 2 })).toThrow("已被其他操作更新");
    rollbackSettingsToSnapshot(doc, doc.snapshots[0]!.revision, doc.globalRevision);
    mo(doc.executor, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    for (const [key, vals, msg] of [
      ["autoArchiveDays", [0, -1, 1.5, 3651, Infinity, NaN, "7", null, true, {}], "自动归档天数"],
      ["autoArchiveEnabled", [0, "false", null, {}], "自动归档开关"],
    ] as const) {
      for (const v of vals) {
        const d = mkDoc();
        const before = structuredClone(d);
        expect(() => upd(d, d.revisions.executor, { [key]: v })).toThrow(msg);
        eq(d, before);
      }
    }

    const intervals = vi.spyOn(globalThis, "setInterval");
    const [started, fin] = [createGate(), createGate()];
    const f = await titleHubFx({
      enableLocalEnv: false,
      respond: async () => {
        started.resolve();
        await fin.promise;
        return textTurn("完成");
      },
    });
    const sweep = () => f.hub.archiveInactiveTopics();
    const age = (ts: TopicSummary[], days = 8) => f.commit((st) => {
      for (const t of ts) st.topics![t.id]!.updatedAt = Date.now() - days * DAY;
    });
    const cfg = (patch: { autoArchiveEnabled?: boolean; autoArchiveDays?: number }) => {
      const ex = f.hub.getSettingsView().blocks.executor;
      return f.hub.updateSettingsBlock("executor", ex.revision, { ...ex.value, ...patch });
    };

    const [ord, proj, mast, rec, del] = await Promise.all(["普通", "项目", "主标记", "最近", "已删"].map((n) => f.create(n)));
    const now = Date.now();
    await age([ord, proj, mast, del]);
    await f.commit(async (st, tx) => {
      (await tx.doc(KuloProjectsDoc)).projects["proj-arch"] = {
        id: "proj-arch", name: "P", deviceId: "local", workspaceDir: f.localEnvRoot,
        directoryId: "d", grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1,
      } as ProjectRecord;
      st.topics![proj.id]!.projectId = "proj-arch";
      st.topics![mast.id]!.master = true;
      st.topics![del.id]!.deletedAt = now;
      st.topics!.root!.updatedAt = now - 100 * DAY;
      delete st.topics!.root!.master;
      await tx.appendEntry(ord.conversationId as ConversationId, {
        kind: "kulo.user", data: { kuloContentVersion: 1, text: "保留消息", attachments: [], createdAt: now - 8 * DAY },
        model: [{ role: "user", content: "保留消息", timestamp: now - 8 * DAY }],
      });
    });
    const changes: TopicSummary[][] = [];
    const unsub = f.hub.subscribe({ onTopics: (ts) => changes.push(ts) });
    const archived = await sweep();
    unsub();
    eq(archived.map((t) => t.id).sort(), [ord.id, proj.id].sort());
    is(changes.length, 1);
    eq(changes[0]!.filter((t) => t.archived).map((t) => t.id).sort(), [ord.id, proj.id].sort());
    const list = await f.hub.listTopics();
    for (const id of ["root", mast.id, rec.id]) expect(list.find((t) => t.id === id)?.archived).not.toBe(true);
    is(list.find((t) => t.id === ord.id)?.lastMessagePreview, "保留消息");
    is((await f.hub.getTopicView(ord.id)).messages.some((m) => m.text === "保留消息"), true);
    await expect(f.hub.patchTopic("root", { archived: true })).rejects.toThrow("主对话不可归档");
    await expect(f.hub.deleteTopic("root")).rejects.toThrow("主对话不可删除");

    const statuses = ["queued", "running", "pausing", "waiting", "blocked"] as const;
    const unf = await Promise.all(statuses.map((s) => f.create(s)));
    const [queued, recMsg, recTask, idle, liveT, periodic] = await Promise.all(
      ["排队", "自动", "近任务", "可归档", "长回复", "定时"].map((n) => f.create(n)),
    );
    await age([...unf, queued, recMsg, recTask, idle]);
    await f.commit(async (st, tx) => {
      for (const [i, t] of [...unf, recTask].entries()) {
        const status = statuses[i] ?? "ready";
        st.tickets[`T-${i}`] = {
          id: `T-${i}`, commandId: `T-${i}`, title: t.title, goal: "t", scope: "t", role: "coder", status,
          envId: "offline", workspaceDir: "/tmp/t", workerConversationId: 5000 + i, runEpoch: 1,
          createdAt: now - 8 * DAY, updatedAt: status === "ready" ? Date.now() : now - 8 * DAY,
          originTopicId: t.id, originConversationId: t.conversationId,
        } satisfies TicketRecord;
      }
      (await tx.doc(InboxDoc, queued.conversationId as ConversationId)).items.push({ id: 999 as SubmissionId, mode: "followUp", content: "等待" });
      await tx.appendEntry(recMsg.conversationId as ConversationId, { kind: "kulo.user", data: { text: "新消息", createdAt: Date.now() } });
    });
    eq((await sweep()).map((t) => t.id), [idle.id]);
    await f.commit(async (st, tx) => {
      (await tx.doc(InboxDoc, queued.conversationId as ConversationId)).items = [];
      st.topics![queued.id]!.updatedAt = Date.now();
    });

    const sub = await f.sendMsg(liveT.id, "处理请求");
    await started.promise;
    is((await f.topic(liveT.id))?.lastMessagePreview, "处理请求");
    await age([liveT]);
    eq(await sweep(), []);
    fin.resolve();
    await sub.wait(ctx);
    await waitFor(async () => {
      const u = await f.topic(liveT.id);
      return u && u.updatedAt > Date.now() - DAY && u.lastMessagePreview === "完成" ? u : null;
    });
    eq(await sweep(), []);

    await age([periodic]);
    const tick = intervals.mock.calls.findLast((c) => c[1] === 60_000)?.[0];
    is(typeof tick, "function");
    (tick as () => void)();
    await waitFor(async () => (await f.topic(periodic.id))?.archived === true);

    await cfg({ autoArchiveEnabled: false, autoArchiveDays: 10 });
    const rest = await f.create("等待恢复");
    await age([rest]);
    eq(await sweep(), []);
    await cfg({ autoArchiveEnabled: true });
    expect((await f.topic(rest.id))?.archived).not.toBe(true);
    await cfg({ autoArchiveDays: 3 });
    is((await f.topic(rest.id))?.archived, true);
    await f.hub.patchTopic(rest.id, { archived: false });
    eq(await sweep(), []);
    mo(await f.topic(rest.id), { archived: false, title: "等待恢复" });

    await cfg({ autoArchiveEnabled: false, autoArchiveDays: 2 });
    const startup = await f.create("重启检查");
    await age([startup]);
    await f.close();
    const r1 = await titleHubFx({ enableLocalEnv: false, stateDir: f.stateDir });
    mo(r1.hub.getSettingsView().blocks.executor.value, { autoArchiveEnabled: false, autoArchiveDays: 2 });
    expect((await r1.topic(startup.id))?.archived).not.toBe(true);
    await r1.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloSettingsDoc)).executor.autoArchiveEnabled = true;
    }, ctx);
    await r1.close();
    const r2 = await titleHubFx({ enableLocalEnv: false, stateDir: f.stateDir });
    eq([(await r2.topic(startup.id))?.archived, (await r2.topic("root"))?.archived !== true], [true, true]);

    eq(summarizeTopicPreview([
      { role: "user", text: "Hello", createdAt: 1000 },
      { role: "system_note", text: "ignored", createdAt: 1500 },
      { role: "assistant", text: "### Morning Briefing\n- Build **passed** with `0` warnings.", createdAt: 2000 },
    ]), { preview: "Morning Briefing - Build passed with 0 warnings.", at: 2000 });
    const trunc = summarizeTopicPreview([{ role: "assistant", text: "```ts\nconst x = 1;\n```\n" + "A".repeat(200), createdAt: 3000 }], 40);
    eq([trunc?.preview.startsWith("[code] A"), trunc?.preview.endsWith("…"), (trunc?.preview.length ?? 99) <= 40, trunc?.at], [true, true, true, 3000]);
    for (const empty of [[{ role: "system_note", text: "n" }], [{ role: "dispatch", text: "t" }], []]) {
      is(summarizeTopicPreview(empty as never), undefined);
    }
    const tp = makeTopicSummary("t1", { title: "D", createdAt: 100, updatedAt: 100 });
    for (const [inp, changed, expected] of [
      [undefined, false, {}],
      [{ preview: "Hello", at: 150 }, true, { updatedAt: 100, lastMessagePreview: "Hello", lastMessageAt: 150 }],
      [{ preview: "Hello", at: 150 }, false, {}],
      [{ preview: "Reply", at: 140 }, true, { updatedAt: 100, lastMessagePreview: "Reply", lastMessageAt: 150 }],
    ] as const) {
      is(applyTopicPreview(tp, inp, 200), changed);
      mo(tp, expected);
    }
  });
});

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

const mkArchTkt = (over: Partial<TicketRecord> & { id: string }): TicketRecord => ({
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
        provenance: {
          conversationId, topicId: "root", entryId: 1,
          sourceRole: projectId ? "system_ticket" : "user", ...(projectId ? { projectId } : {}),
        },
        createdAt: 10, updatedAt: 10,
      });
    }
  }, ctx);

const sleepTask = (name: string) => defineTask<Record<string, never>, { phase: "wait" }, null>({
  name, version: 1, initial: () => ({ phase: "wait" }),
  phases: {
    wait: async (_t, rt, c) => void await rt.commit(
      async () => ({ status: "sleeping", until: rt.now() + 60_000, checkpoint: { phase: "wait" } }), c,
    ),
  },
  abort: async (_t, rt, c) => void await rt.commit(
    async () => ({ status: "terminal", outcome: { status: "aborted" } }), c,
  ),
});

describe("Main conversation Archive & Rotate", () => {
  it("rotates consecutively, persists across restart, empty no-op, startup finalize replay", async () => {
    const f = await archiveHub(["第一代回复", "第二代回复", "第三代回复"]);
    const c1 = f.rootId();
    eq(await f.hub.archiveMainConversation({ expectedConversationId: c1 }), {
      archived: false, reason: "empty_conversation", rootConversationId: c1,
    });
    await f.sendIdle("第一代：ALPHA");
    const r1 = await f.arch(c1);
    mo(r1.archivedTopic, { archived: true, archivedFromRoot: true, conversationId: c1 });
    expect(r1.rootConversationId).toBeGreaterThan(c1);
    is(f.rootId(), r1.rootConversationId);

    is((await f.sendIdle("第二代消息")).status, "done");
    const v2 = await f.hub.getTopicView("root");
    eq([
      v2.conversationId,
      v2.messages.some((m) => m.role === "assistant" && m.text.includes("第二代回复")),
      v2.messages.some((m) => m.text.includes("ALPHA")),
    ], [r1.rootConversationId, true, false]);

    const r2 = await f.arch(r1.rootConversationId);
    expect([r2.archivedTopic.conversationId, r2.rootConversationId > r1.rootConversationId, (await f.sendIdle("第三代消息")).status])
      .toEqual([r1.rootConversationId, true, "done"]);
    const gen3 = r2.rootConversationId;
    await f.close();

    const re = await archiveHub(["重启回复"], { stateDir: f.stateDir });
    is(re.rootId(), gen3);
    const snap = await re.hub.getFullClientSnapshot("root");
    mo(snap, { activeTopicId: "root", activeConversationId: gen3 });
    const arch = snap.topics.filter((t) => t.archivedFromRoot);
    const st = await re.snap(KuloStateDoc);
    eq([
      snap.messages.some((m) => m.text.includes("第三代消息")), snap.messages.some((m) => m.text.includes("ALPHA")),
      arch.length, arch.every((t) => t.archived),
      resolveActiveRootConversationId(st), isActiveRootConversation(gen3, st), isActiveRootConversation(c1, st),
    ], [true, false, 2, true, gen3, true, false]);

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
    eq([
      (await re1.snap(KuloStateDoc))?.pendingMainArchiveFinalize, v.conversationId,
      v.messages.some((m) => m.text.includes("旋转后的新消息")),
      (await re1.snap(KuloWorkingMemoryDoc))?.cursors?.[String(nc)]?.needsBaselineRefresh,
    ], [undefined, nc, true, undefined]);
    await re1.hub.deleteTopic(archId, ctx);
    await inject(re1, true);
    await re1.close();
    const re2 = await archiveHub([], { stateDir: f2.stateDir });
    eq([
      (await re2.snap(KuloWorkingMemoryDoc))?.cursors?.[String(oc)],
      (await re2.snap(KuloStateDoc))?.pendingMainArchiveFinalize,
    ], [undefined, undefined]);
  });

  it("blockers, HTTP security, ticket migration, write-freeze, and clean restore", async () => {
    const f = await archiveHub(["回复一", "还原后回复"], { http: true });
    const c1 = f.rootId();
    await f.sendIdle("归档前对话");
    await f.err409(c1 + 99, "root_conversation_changed");

    const blockers: Array<[string, any, (d: any) => void, (d: any) => void]> = [
      ["blocking_tickets", KuloStateDoc, (d) => {
        d.tickets["T-blk"] = mkArchTkt({ id: "T-blk", finalRelayPending: true, originConversationId: c1 });
      }, (d) => { delete d.tickets["T-blk"].finalRelayPending; }],
      ["pending_confirmations", ActionConfirmationsDoc, (d) => {
        d.byId = { ...d.byId, c1: {
          id: "c1", conversationId: c1, kind: "host_action", fingerprint: "fp", status: "pending", actionMap: {}, createdAt: 1,
          payload: { kind: "host_action", envId: "local", envName: "local", summary: "t", commands: ["echo hi"] },
        } };
      }, (d) => { delete d.byId?.c1; }],
      ["pending_media_jobs", KuloMediaJobsDoc, (d) => {
        d.jobs["mj-1"] = {
          id: "mj-1", kind: "image", status: "running", capabilityId: "cap", modelId: "img", prompt: "cat", count: 1,
          source: { conversationId: c1, topicId: "root" }, createdAt: 1, updatedAt: 1, fingerprint: "fp",
          connection: { id: "c1", adapter: "openai-image", name: "n", baseUrl: "https://example.test", origin: "https://example.test", revision: 1, hasCredential: true },
        };
      }, (d) => { delete d.jobs["mj-1"]; }],
      ["pending_media_relays", MediaNoticesDoc, (d) => {
        d.pendingRelays = { [String(c1)]: [{ eventKey: "ev-1", jobId: "mj-1", kind: "completed", queuedAt: 1 }] };
      }, (d) => { delete d.pendingRelays; }],
    ];
    for (const [code, doc, set, clr] of blockers) {
      await f.tx(async (t) => set(await t.doc(doc)));
      await f.err409(c1, code);
      await f.tx(async (t) => clr(await t.doc(doc)));
    }

    f.hub.voiceCalls.taskUpdated("root", "T-blk", "done", "closed");
    is(f.hub.voiceCalls.hasActiveOrPendingCallForTopic("root"), false);

    const post = <T = any>(body: unknown, o: { token?: string | null; origin?: string } = {}) =>
      f.api!.post<T>("/api/topics/root/archive", body, {
        ...(o.token !== undefined ? { token: o.token } : {}),
        headers: { origin: o.origin ?? f.server!.url },
      });
    const xOrg = await post({ expectedConversationId: c1 }, { origin: "https://evil.example" });
    eq([
      (await post({ expectedConversationId: c1 }, { token: null })).status,
      xOrg.status, xOrg.headers.get("cache-control"),
      (await post({ expectedConversationId: c1, extra: true })).status,
    ], [401, 403, "no-store", 400]);

    const card = await f.hub.uiCards.show(makeUiFormCard("卡片"), { conversationId: c1, callId: "tc-1", actorRole: "router" });
    const ok = await post({ expectedConversationId: c1 });
    eq([ok.status, ok.headers.get("cache-control"), ok.data.archived], [200, "no-store", true]);
    const archId = ok.data.archivedTopic.id;
    mo((await f.snap(KuloStateDoc))?.tickets["T-blk"], { originTopicId: archId, originConversationId: c1 });

    for (const op of [
      () => f.hub.sendUserMessage("写归档", { topicId: archId }),
      () => f.hub.retryTurn(archId),
      () => f.hub.compactTopic(archId),
      () => f.hub.uiCards.submit({
        cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, values: {}, commandId: "c-arch",
      }, { conversationId: c1 }),
      () => f.hub.voiceCalls.create({ topicId: archId, principalId: "local", clientId: "c", commandId: "v1" }),
    ]) await rej(op(), "topic_archived", 409);

    eq([
      (await f.hub.patchTopic(archId, { archived: false })).archived,
      f.rootId(),
      (await sendAndWait(f.hub, "还原发言", { topicId: archId })).status,
    ], [false, ok.data.rootConversationId, "done"]);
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
    ]) await rej(f.hub.deliverClientMessage(msg), "root_conversation_rotated", 409);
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
    const bmItem = {
      bank: "private" as const, scopeKind: "topic" as const, topicId: "root", conversationId: c2,
      source: "flush" as const, evidenceLevel: "user_decision" as const, category: "fact" as const,
    };
    await bm.store.retain({ ...bmItem, callerRole: "router", sourceId: "flush:rebind", content: "内置记忆条目", now: Date.now() });
    await f.tx(async (t) => {
      const d = await t.doc(BuiltinMemoryDoc);
      d.pendingDeliveries["flush:pending"] = {
        ...bmItem, sourceId: "flush:pending", content: "待落盘条目",
        clearEpoch: d.clearTargetEpoch, engineEpoch: d.engineEpoch, createdAt: Date.now(),
      };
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
    eq([
      (await f.snap(BuiltinMemoryDoc))?.pendingDeliveries["flush:pending"]?.topicId,
      (await bm.store.recall("内置记忆条目", { callerRole: "router", bank: "private", topicId: "topic-arch-1", limit: 5 }))
        .some((x) => x.topicId === "topic-arch-1"),
    ], ["topic-arch-1", true]);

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
    {
      usage: {
        input: 11, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 18,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  );

  type CompOpts = {
    storage?: Storage; maxSourceChars?: number; reserveTokens?: number;
    automatic?: boolean; retry?: boolean; isActive?: () => boolean;
    respond?: (r: TranscriptContext, sig?: AbortSignal) =>
      ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>;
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
        compaction: {
          enabled: o.automatic ?? false, keepRecentTokens: 128,
          reserveTokens: o.reserveTokens ?? 512, backgroundTokens: 0,
        },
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
    eq([a.reqs.slice(prevN).some(isBC), wire(a.reqs[prevN]!).includes("ORIGINAL=137")], [false, true]);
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
    eq([
      fs?.lastError?.includes("summary provider unavailable"), Object.values(fs?.jobs ?? {})[0]?.status,
      fs?.active, fail.reqs.filter(isBC).length, fail.reqs.filter((r) => !isBC(r)).length,
    ], [true, "failed", null, 1, 1]);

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
    eq([await th.compReasons(), th.reqs.filter(isNat).length], [[{ reason: "threshold" }], 0]);

    let ov = false;
    const ovApp = await compApp({
      automatic: true, maxSourceChars: 1024,
      respond: (r) => (!isBC(r) && !ov ? ((ov = true), errTurn("maximum context length exceeded")) : sumReply(r)),
    });
    await ovApp.seed();
    await ovApp.ctrl.setEnabled(ovApp.conv.id, true);
    eq([(await ovApp.input("继续")).status, await ovApp.compReasons(), ovApp.reqs.filter(isNat).length], ["done", [{ reason: "overflow" }], 0]);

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
    eq([
      s2.conv.id, (await s2.snap())?.active, s2.reqs.length,
      (await s2.harness.snapshot(ContextCompactionDoc, s2.conv.id, ctx))?.enabled,
    ], [s1.conv.id, snap1?.active, 0, true]);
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
    const asst = (id: number, text: string, extra: Partial<ChatDisplayItem> = {}): ChatDisplayItem => ({
      id, role: "assistant", text, ...extra,
    });
    const disp = (id: number, responseId: number, ticketId = "T-1"): ChatDisplayItem => ({
      id, role: "dispatch", text: "修复登录", responseId, dispatch: { actionLabel: "派发任务", ticketId, title: "修复登录" },
    });
    const card = (cardId: string, title: string): UiCardSnapshot => ({
      cardId, schemaVersion: 1, catalogVersion: 3, title, status: "ready", revision: 1,
      spec: { root: "root", elements: { root: { type: "Card", props: { title } } } },
      actions: [{ id: "confirm", label: "确认", kind: "submit" }], committedState: {}, originConversationId: 1,
    });
    let nid = 0;
    const det = (
      prev: ReturnType<typeof createTopicNotificationBaseline>,
      messages: ChatDisplayItem[],
      extra: Partial<Parameters<typeof detectMainSessionNotification>[0]> = {},
    ) => detectMainSessionNotification({
      topicId: "root", previous: prev, messages, live: idle, createId: () => `e${++nid}`, ...extra,
    });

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
    const attM = asst(11, "", {
      responseId: 11, attachments: [{ id: "a1", name: "report.pdf", kind: "file", mimeType: "application/pdf", size: 100 }],
    });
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
    })], {
      topicId: "topic_sec", topicTitle: "发布 sk-secret-123",
      now: 9000, redact: (t) => t.replaceAll("sk-secret-123", "[REDACTED]"),
    });
    eq(attn.event, {
      id: "e5", kind: "attention_required", topicId: "topic_sec",
      topicTitle: "发布 [REDACTED]", summary: "合并变更 [REDACTED]", createdAt: 9000,
    });

    const ab = det(base, [], { live: { ...idle, runFailure: { taskId: 1, reason: "aborted" } } });
    const failLive = { ...idle, runFailure: { taskId: 2, reason: "rate_limit" as const, detail: "429" } };
    const fl = det(ab.next, [], { live: failLive, now: 9999 });
    eq([
      ab.event, fl.event, (fl.event?.summary?.length ?? 0) > 0, det(fl.next, [], { live: failLive }).event,
    ], [null, { id: "e6", kind: "run_failed", topicId: "root", summary: expect.any(String), createdAt: 9999 }, true, null]);

    for (const b of ["io.kulo.desktop", "io.kulo.desktop.dev", "io.kulo.app", "io.moco.desktop.dev"]) {
      eq([isMacOsSensitiveBundleId(b), isSensitiveNotificationPayload({ appId: b, title: "回复完成", body: "主会话" })], [true, true]);
    }
    is(isMacOsSensitiveBundleId("com.tencent.xinWeChat"), false);
  });
});
