import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  AssistantEntry, CompactionEntry, Harness, MemoryStorage, ToolResultEntry, UserEntry, createRegistry,
  type Conversation, type ConversationId, type EntryDraft, type EntryId, type EntryRecord, type JsonObject,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  SIDE_QUESTION_MAX_USER_TURNS, SIDE_QUESTION_TTL_MS, formatSideQuestionInsertDraft, parseBtwCommand,
  type ChatAttachment, type ChatReplyReference, type ConversationFilesPage, type ConversationMessageWindow,
  type ConversationSearchPage, type ProjectRecord,
} from "@kulo/protocol";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import { KuloIdentityFiles } from "../packages/hub/src/identity-files.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "../packages/hub/src/settings.js";
import { SideQuestionService, SideQuestionsDoc, findSafeForkBoundary, selectSafeForkBoundaryFromDescending } from "../packages/hub/src/side-questions.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { KuloConversationHistory } from "../packages/hub/src/conversation-history.js";
import { wrapRedactedStorage } from "../packages/hub/src/credential-redaction.js";
import {
  DeliveryReceiptDoc, clientDeliveryIntent, validateReliableClientMessage, type ReliableClientMessage,
} from "../packages/hub/src/delivery-receipts.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { applySettingsBlockUpdate, rollbackSettingsToSnapshot } from "../packages/hub/src/settings.js";
import { KuloSkills, KuloSkillsDoc, type KuloSkillsOptions } from "../packages/hub/src/skills.js";
import { WorkerRecoveryEntry, ensureDefaultRootTopic, isOrchestratorConversation } from "../packages/hub/src/state.js";
import { createHistoryToolsExtension } from "../packages/hub/src/tools-history.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import { makeTopicSummary } from "./helpers/domain-fixtures.js";
import {
  createHubFixture, createScriptedModels, extractSystemText, sendAndWait, textTurn, toolTurn,
  waitForTopicSettled, type HubFixture, type ScriptedFn,
} from "./helpers/hub-harness.js";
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
