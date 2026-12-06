import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import {
  AssistantEntry, CompactionEntry, Harness, MemoryStorage, ToolResultEntry, UserEntry, createRegistry,
  type Conversation, type ConversationId, type EntryDraft, type EntryId, type EntryRecord, type JsonObject,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import type {
  ChatAttachment, ChatReplyReference, ConversationFilesPage, ConversationMessageWindow,
  ConversationSearchPage, ProjectRecord, TopicSummary,
} from "@kulo/protocol";
import { KuloConversationHistory } from "../packages/hub/src/conversation-history.js";
import { wrapRedactedStorage } from "../packages/hub/src/credential-redaction.js";
import { DeliveryReceiptDoc, clientDeliveryIntent, validateReliableClientMessage, type ReliableClientMessage } from "../packages/hub/src/delivery-receipts.js";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import { KuloIdentityFiles } from "../packages/hub/src/identity-files.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { applySettingsBlockUpdate, KuloSettingsDoc, rollbackSettingsToSnapshot, type KuloDurableSettings } from "../packages/hub/src/settings.js";
import { KuloSkills, KuloSkillsDoc, type KuloSkillsOptions } from "../packages/hub/src/skills.js";
import { KuloStateDoc, WorkerRecoveryEntry, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { createHistoryToolsExtension } from "../packages/hub/src/tools-history.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import { createHubFixture, createScriptedModels, textTurn, toolTurn, type ScriptedFn } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "",
    KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
  });
});
afterEach(() => vi.restoreAllMocks());

const rejCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const uDraft = (content: string, timestamp = 1000): EntryDraft => ({
  kind: UserEntry.kind, model: [{ role: "user", content, timestamp }],
});
const kUser = (text: string, attachments: ChatAttachment[]) => ({ kuloContentVersion: 1, text, attachments });
const tRes = (toolName: string, text: string, toolCallId = "tc") => ({
  model: [{
    role: "toolResult" as const, toolName, toolCallId, isError: false,
    content: [{ type: "text" as const, text }], timestamp: 1100,
  }],
});
const pubData = (text: string, assets: ChatAttachment[] = []) => ({
  parts: [{ partId: "text", type: "markdown", text }, ...assets.map((a) => ({ partId: a.id, type: a.kind, assetId: a.id }))],
  fallbackText: text,
}) as JsonObject;
const asstDraft = (content: unknown[]) => ({
  model: [{ ...fauxAssistantMessage([]), content }],
});

async function histFx(opts: { dir?: string; redact?: (t: string) => string } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-hist-");
  const scripted = createScriptedModels({ provider: "hist-test", modelId: "test" });
  const reg = createRegistry();
  let history!: KuloConversationHistory;
  const hExt = createHistoryToolsExtension(() => history);
  const sExt = createToolSearchExtension();
  reg.install(hExt);
  reg.install(sExt);
  const raw = await openNodeSqliteStorage(path.join(dir, "durable.sqlite"));
  const harness = await Harness.open(
    opts.redact ? wrapRedactedStorage(raw, opts.redact) : raw,
    { models: scripted.models, registry: reg, settings: { compaction: { enabled: false } } },
    ctx,
  );
  registerCleanup(() => harness.close(ctx));
  const root = await harness.root(ctx, {
    agent: { model: { provider: "hist-test", modelId: "test" }, extensions: [hExt, sExt] },
  });
  await harness.commit(async (tx) => {
    ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
  }, ctx);
  history = new KuloConversationHistory({ harness, stateDir: dir });
  registerCleanup(() => history.close());
  const rootId = Number(root.id);
  const add = async (entry: EntryDraft, conv: Conversation = root) => {
    await (await conv.submit({ type: "write", entry }, ctx)).wait(ctx);
    return Number((await conv.entries({}, 1, undefined, ctx)).items[0]!.id);
  };
  const srch = (query: string, extra: Record<string, unknown> = {}, cid = rootId) =>
    history.search(cid, { query, ...extra });
  const srchIds = async (query: string, extra: Record<string, unknown> = {}, cid = rootId) =>
    (await srch(query, extra, cid)).matches.map((m) => m.entryId);
  const rd = (entryId: number, extra: Record<string, unknown> = {}, cid = rootId) =>
    history.read(cid, { entryId, ...extra });
  const topic = async (title: string, projectId?: string) => {
    const conv = await harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "hist-test", modelId: "test" }, extensions: [hExt] },
    }, ctx);
    const rec: TopicSummary = {
      id: "topic-" + conv.id, conversationId: Number(conv.id), title,
      projectId: projectId ?? null, createdAt: 1, updatedAt: 1,
    };
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![rec.id] = rec;
      st.conversationToTopic![String(conv.id)] = rec.id;
    }, ctx);
    return { conv, rec, id: Number(conv.id) };
  };
  const project = async (id: string) => {
    const rec: ProjectRecord = {
      id, name: id, deviceId: "local", workspaceDir: "/p/" + id, directoryId: id,
      revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1,
    };
    await harness.commit(async (tx) => {
      (await tx.doc(KuloProjectsDoc)).projects[id] = rec;
    }, ctx);
    return rec;
  };
  return { dir, harness, root, rootId, history, scripted, add, srch, srchIds, rd, topic, project };
}

async function queryFx(stateDir?: string) {
  const f = await createHubFixture({
    prefix: "kulo-qry-", modelId: "query-test", enableLocalEnv: true, http: true,
    config: { ...(stateDir ? { stateDir } : {}), workerEnvIds: [] },
  });
  const root = f.hub.rootConversation.id;
  const put = async (kind: unknown, draft: Record<string, unknown>, cid: ConversationId = root) =>
    Number((await f.hub.harness.commit((tx) => tx.appendEntry(kind as never, cid, draft as never), ctx)).id);
  const user = (content: string, cid: ConversationId = root) =>
    put(UserEntry, { model: [{ role: "user", content, timestamp: Date.now() }] }, cid);
  const pub = (text: string, cid: ConversationId = root, assets: ChatAttachment[] = []) =>
    put(ContentPublicationEntry, { data: pubData(text, assets) }, cid);
  const fill = (n: number, cid: ConversationId = root) =>
    f.hub.harness.commit(async (tx) => {
      for (let i = 0; i < n; i++) {
        await tx.appendEntry(UserEntry, cid, { model: [{ role: "user", content: `后续 ${i}`, timestamp: Date.now() }] });
      }
    }, ctx);
  const upload = (name: string, cid: ConversationId = root) => {
    const a = f.hub.uploads.saveUpload({ name, mimeType: "text/plain", bytes: Buffer.from("ex"), ownerId: "local" });
    f.hub.uploads.bindAttachments([a], `conversation:${Number(cid)}`, "local");
    return a;
  };
  const sq = (query: string, extra: Record<string, unknown> = {}) => f.hub.searchConversations({ query, ...extra });
  const get = <T = unknown>(p: string, o?: { token?: string | null }) => f.api!.get<T>(p, o);
  return { ...f, api: f.api!, get, root, put, user, pub, fill, upload, sq };
}

describe("complete conversation history", () => {
  it("finds compacted history beyond 100 entries, paginates tool output, and supports CJK/keyword/date cursors", async () => {
    const f = await histFx();
    const first = await f.add(uDraft("协议端口 43127，方案乙否决"));
    for (let i = 0; i < 125; i++) await f.add(uDraft("日常 " + i, 2000 + i));
    const recent = await f.add(uDraft("最近工作", 5000));
    await f.add({
      kind: CompactionEntry.kind, head: recent as EntryId, data: { reason: "manual" },
      model: [{ role: "user", content: "已总结", timestamp: 6000 }],
    });
    expect(JSON.stringify((await f.root.context(ctx)).messages)).not.toContain("43127");
    const hit = await f.srch("协议端口");
    expect(hit.matches).toHaveLength(1);
    expect(hit.matches[0]).toMatchObject({ entryId: first, conversationId: f.rootId, historical: true, role: "user" });
    expect((await f.rd(first)).text).toContain("43127");

    const longText = "输出\n" + "日志 ".repeat(1100) + "\n原值 0.003125\n末";
    const tId = await f.add({ kind: ToolResultEntry.kind, data: { diagnostics: [] }, ...tRes("read", longText, "r-src") });
    expect((await f.srch("0.003125", { maxChars: 240 })).matches[0]?.excerpt).toContain("0.003125");
    let offset = 0;
    let combined = "";
    for (;;) {
      const p = await f.rd(tId, { offset, limit: 300 });
      expect(p).toMatchObject({ historical: true, entryId: tId, role: "tool_result", totalLength: longText.length });
      expect(p.text.length).toBeLessThanOrEqual(300);
      combined += p.text;
      if (p.nextOffset === undefined) break;
      offset = p.nextOffset;
    }
    expect(combined).toBe(longText);
    await rejCode(f.rd(tId, { offset: longText.length + 1 }), "invalid_history_offset");

    const cjk = await f.topic("CJK");
    const ids: number[] = [];
    for (let i = 0; i < 7; i++) ids.push(await f.add(uDraft("任务 alpha " + i, 1000 + i * 1000), cjk.conv));
    await f.add(uDraft("仅 alpha", 9000), cjk.conv);
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const p = await f.srch("任务 alpha", { mode: "keywords", after: 2000, before: 7000, limit: 2, cursor }, cjk.id);
      seen.push(...p.matches.map((m) => m.entryId));
      cursor = p.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids.slice(1, 6).reverse());
    expect(new Set(seen).size).toBe(seen.length);
    const sh = await f.srch("任务", { maxChars: 15 }, cjk.id);
    expect(sh.matches.map((m) => m.excerpt).join("").length).toBeLessThanOrEqual(15);
    await rejCode(f.srch("任务", { cursor: "bad" }, cjk.id), "invalid_history_cursor");
    await rejCode(f.srch("任务", { after: 7000, before: 2000 }, cjk.id), "invalid_history_input");
    expect(await f.srchIds('" OR *', {}, cjk.id)).toEqual([]);
  });

  it("persists cursor across reopen and enforces project, caller, redaction, media, and tool boundaries", async () => {
    const f = await histFx();
    const first = await f.add(uDraft("原始决定 0.0625"));
    const before = await f.srch("0.0625");
    await f.history.close();
    const next = await f.add(uDraft("新增决定"));
    const calls: Array<{ minEntryId?: EntryId; order?: string }> = [];
    const origConv = f.harness.conversation.bind(f.harness);
    vi.spyOn(f.harness, "conversation").mockImplementation(async (...args) => {
      const c = await origConv(...args);
      if (!c) return c;
      const origE = c.entries.bind(c);
      return Object.assign(Object.create(Object.getPrototypeOf(c)), c, {
        entries: (...p: Parameters<Conversation["entries"]>) => {
          calls.push(p[0]);
          return origE(...p);
        },
      });
    });
    const reHist = new KuloConversationHistory({ harness: f.harness, stateDir: f.dir });
    registerCleanup(() => reHist.close());
    expect((await reHist.search(f.rootId, { query: "决定" })).matches.map((m) => m.entryId)).toEqual([next, first]);
    expect(calls.filter((q) => q.order === "ascending")).toMatchObject([{ minEntryId: first + 1 }]);
    calls.length = 0;
    await reHist.search(f.rootId, { query: "决定" });
    expect(calls.filter((q) => q.order === "ascending")).toEqual([]);
    await reHist.close();
    await f.harness.close(ctx);

    const fRe = await histFx({ dir: f.dir });
    expect(fRe.rootId).toBe(f.rootId);
    expect((await fRe.srch("0.0625")).matches).toEqual(before.matches);
    expect((await fRe.rd(first)).text).toContain("0.0625");
    await fRe.add(uDraft("恢复后新增 0.0625"));
    expect(await fRe.srchIds("0.0625")).toHaveLength(2);

    await fRe.project("p-a");
    await fRe.project("p-b");
    const [a, sib, oth] = await Promise.all([fRe.topic("A", "p-a"), fRe.topic("Sib", "p-a"), fRe.topic("Oth", "p-b")]);
    const local = await fRe.add(uDraft("同词：本会话"), a.conv);
    const shared = await fRe.add(uDraft("同词：同项目"), sib.conv);
    const foreign = await fRe.add(uDraft("同词：他项目"), oth.conv);
    expect(await fRe.srchIds("同词", {}, a.id)).toEqual([local]);
    expect(await fRe.srchIds("同词", { scope: "project" }, a.id)).toEqual([shared, local]);
    expect((await fRe.rd(shared, { conversationId: sib.id }, a.id)).text).toContain("同项目");
    await rejCode(fRe.rd(foreign, { conversationId: oth.id }, a.id), "history_forbidden");
    const p1 = await fRe.srch("同词", { scope: "project", limit: 1 }, a.id);
    await fRe.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).topics![sib.rec.id]!.projectId = "p-b";
    }, ctx);
    expect(await fRe.srchIds("同词", { scope: "project" }, a.id)).toEqual([local]);
    await rejCode(fRe.srch("同词", { scope: "project", cursor: p1.nextCursor }, a.id), "history_cursor_changed");
    await rejCode(fRe.rd(shared, { conversationId: sib.id }, a.id), "history_forbidden");
    await fRe.harness.commit(async (tx) => {
      (await tx.doc(KuloProjectsDoc)).projects["p-a"]!.deletedAt = 10;
    }, ctx);
    await rejCode(fRe.srch("同词", {}, a.id), "history_forbidden");

    const del = await fRe.topic("删");
    const delE = await fRe.add(uDraft("不可见"), del.conv);
    await fRe.srch("不可见", {}, del.id);
    await fRe.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).topics![del.rec.id]!.deletedAt = 20;
    }, ctx);
    await rejCode(fRe.rd(delE, {}, del.id), "history_forbidden");
    const wk = await fRe.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await fRe.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).conversationToTicket[String(wk.id)] = "w-priv";
    }, ctx);
    await rejCode(fRe.srch("x", {}, Number(wk.id)), "history_forbidden");
    const setC = await fRe.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await rejCode(fRe.srch("x", {}, Number(setC.id)), "history_forbidden");
    const sysE = await fRe.add({ kind: "pi.system", model: [{ role: "system", content: "系统规则", timestamp: 1 }] });
    await fRe.add({ kind: "kulo.memory-context", model: [{ role: "user", content: "私有召回", timestamp: 2 }] });
    expect(await fRe.srchIds("系统规则")).toEqual([]);
    await rejCode(fRe.rd(sysE), "history_not_found");

    const voice = await fRe.add({
      kind: VoiceTranscriptEntry.kind, data: { callId: "c1", role: "user", text: "准确阈值", createdAt: 1200 },
    });
    const pub = await fRe.add({
      kind: ContentPublicationEntry.kind,
      data: { parts: [{ partId: "p1", type: "markdown", text: "最终决定" }], fallbackText: "备", createdAt: 1300 },
    });
    const att = await fRe.add({
      kind: KuloUserEntry.kind,
      data: kUser("查附件", [{ id: "att_123", name: "参数原稿.txt", kind: "file", mimeType: "text/plain", size: 5 }]),
      model: [{ role: "user", content: "查附件", timestamp: 1400 }],
    });
    expect((await fRe.srchIds("准确阈值"))[0]).toBe(voice);
    expect((await fRe.srchIds("最终决定"))[0]).toBe(pub);
    expect((await fRe.srchIds("参数原稿"))[0]).toBe(att);
    expect((await fRe.rd(att)).attachments).toEqual([{ id: "att_123", name: "参数原稿.txt" }]);

    const orig = await fRe.add(uDraft("早期端口 51891"));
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
      .filter(ToolResultEntry.is)
      .map((e) => e.model?.[0])
      .filter((m) => m?.role === "toolResult" && m.toolName !== "tool_search");
    expect(res).toHaveLength(2);
    const payloads = res.map((m) => JSON.parse(m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")));
    expect(payloads.find((v) => typeof v.text === "string")).toMatchObject({ historical: true, entryId: orig });
    expect(payloads.find((v) => Array.isArray(v.matches)).matches[0]).toMatchObject({ historical: true, entryId: orig });
    expect(JSON.stringify(res)).toContain("51891");
    expect(res.every((m) => !m.isError)).toBe(true);

    let hides = false;
    const fr = await histFx({ redact: (t) => (hides ? t.replaceAll("synthetic-sensitive-value", "[REDACTED]") : t) });
    const rId = await fr.add(uDraft("资料 synthetic-sensitive-value"));
    expect(await fr.srchIds("synthetic-sensitive-value")).toHaveLength(1);
    hides = true;
    expect(await fr.srchIds("synthetic-sensitive-value")).toEqual([]);
    const rOut = await fr.rd(rId);
    expect(rOut.text).toContain("[REDACTED]");
    expect(rOut.text).not.toContain("synthetic-sensitive-value");
    const db = new DatabaseSync(path.join(fr.dir, "conversation-history.sqlite"), { readOnly: true });
    try {
      expect(JSON.stringify(db.prepare("SELECT normalized FROM history_entries").all())).not.toContain("synthetic-sensitive-value");
    } finally {
      db.close();
    }
  });
});

describe("user conversation HTTP queries & file indexing", () => {
  it("searches compacted text, titles, archived topics, and deduplicated/non-voice files", async () => {
    const f = await queryFx();
    const first = await f.user("灯光 2700K");
    await f.fill(270);
    await f.put(CompactionEntry, {
      data: { reason: "manual" }, head: first, model: [{ role: "user", content: "已压缩", timestamp: Date.now() }],
    });
    expect((await f.hub.getTopicView("root")).messages.some((m) => m.id === first)).toBe(false);
    const r = await f.get<ConversationSearchPage>("/api/conversations/search?q=2700k");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.data.items).toEqual([
      expect.objectContaining({ kind: "message", topicId: "root", messageId: first, role: "user", excerpt: expect.stringContaining("2700K") }),
    ]);
    const win = await f.get<ConversationMessageWindow>(`/api/topics/root/messages/${first}`);
    expect(win.status).toBe(200);
    expect(win.data).toMatchObject({ topicId: "root", messageId: first });
    expect(win.data.messages.some((m) => m.id === first)).toBe(true);
    expect(win.data.messages.length).toBeLessThanOrEqual(91);

    const topic = await f.hub.createTopic("灯光检索");
    await f.hub.patchTopic(topic.id, { archived: true });
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push(await f.user(`灯光 ${i}`));
    const other = await f.pub("灯光对比", topic.conversationId as ConversationId);
    const found: ConversationSearchPage["items"] = [];
    let cursor: string | undefined;
    do {
      const p = await f.get<ConversationSearchPage>(`/api/conversations/search?q=灯光&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(p.status).toBe(200);
      expect(p.data.items.length).toBeLessThanOrEqual(2);
      found.push(...p.data.items);
      cursor = p.data.nextCursor;
    } while (cursor);
    expect(found.filter((i) => i.kind === "message").map((i) => i.messageId)).toEqual([other, ...ids.reverse(), first]);
    expect(found.find((i) => i.kind === "topic")).toMatchObject({ topicId: topic.id, archived: true });
    expect(new Set(found.map((i) => `${i.topicId}:${i.kind}:${i.messageId}`)).size).toBe(found.length);
    const scoped = (await f.get<ConversationSearchPage>(`/api/conversations/search?q=灯光&topicId=${topic.id}`)).data;
    expect(scoped.items.every((i) => i.topicId === topic.id)).toBe(true);
    const p1 = (await f.get<ConversationSearchPage>("/api/conversations/search?q=灯光&limit=1")).data;
    expect((await f.get(`/api/conversations/search?q=其他&cursor=${p1.nextCursor}`)).status).toBe(409);
    await f.hub.deleteTopic(topic.id);
    expect((await f.get(`/api/conversations/search?q=灯光&cursor=${p1.nextCursor}`)).status).toBe(409);
    expect((await f.get<ConversationSearchPage>("/api/conversations/search?q=灯光")).data.items.every((i) => i.topicId !== topic.id)).toBe(true);

    const ff = await queryFx();
    const a1 = ff.upload("最早.txt");
    const a2 = ff.upload("附件.txt");
    const priv = ff.hub.uploads.saveUpload({ name: "私有.txt", mimeType: "text/plain", bytes: Buffer.from("o"), ownerId: "other" });
    ff.hub.uploads.bindAttachments([priv], "conversation:987654");
    await ff.pub("早期", ff.root, [a1]);
    await ff.fill(240);
    const uId = await ff.put(KuloUserEntry, { data: kUser("查附件", [a2]) });
    const latest = await ff.pub("再引", ff.root, [a1, priv]);
    const fp1 = (await ff.get<ConversationFilesPage>("/api/topics/root/files?limit=1")).data;
    expect(fp1).toMatchObject({ total: 2, items: [{ asset: { id: a1.id, name: a1.name }, messageId: latest, role: "assistant" }] });
    expect(fp1.nextCursor).toBeDefined();
    const fp2 = (await ff.get<ConversationFilesPage>(`/api/topics/root/files?limit=1&cursor=${fp1.nextCursor}`)).data;
    expect(fp2).toMatchObject({ total: 2, items: [{ asset: { id: a2.id }, messageId: uId, role: "user" }] });
    expect(fp2.nextCursor).toBeUndefined();
    expect(JSON.stringify([fp1, fp2])).not.toContain(priv.name);
    expect((await ff.sq(a1.name)).items.some((i) => i.messageId === latest)).toBe(true);

    const wav = Buffer.from("RIFF$\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\0\0\0\0", "binary");
    const saveWav = (name: string, presentation?: "voice") =>
      ff.hub.uploads.saveUpload({ name, mimeType: "audio/wav", bytes: wav, ownerId: "local", ...(presentation ? { presentation } : {}) });
    const [v1, v2, real] = [saveWav("voice-1.wav", "voice"), saveWav("watch-voice-123.wav"), saveWav("podcast-clip.wav")];
    ff.hub.uploads.bindAttachments([v1, v2, real], `conversation:${ff.root}`, "local");
    await ff.put(KuloUserEntry, { data: kUser("", [v1, v2, real]) });
    const fIds = (await ff.hub.listTopicFiles("root")).items.map((i) => i.asset.id);
    expect(fIds).toContain(real.id);
    expect(fIds).not.toContain(v1.id);
    expect(fIds).not.toContain(v2.id);
  });

  it("excludes hidden/recovery/receipt entries, honors redaction, scans candidate pages, and handles abort/restart", async () => {
    const f = await queryFx();
    const hidden = await f.hub.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "query-test" } } },
      ctx,
    );
    await f.user("私有线索", hidden.id);
    const toolId = await f.put(ToolResultEntry, tRes("read", "私有线索", "pr"));
    await f.put(AssistantEntry, asstDraft([{ type: "thinking", thinking: "私有线索" }, fauxText("普通回复")]));
    const delT = await f.hub.createTopic("失效");
    await f.user("私有线索", delT.conversationId as ConversationId);
    await f.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).topics![delT.id]!.projectId = "del-p";
      (await tx.doc(KuloProjectsDoc)).projects["del-p"] = { id: "del-p", name: "删", deletedAt: Date.now() } as ProjectRecord;
    }, ctx);
    expect((await f.sq("私有线索")).items).toEqual([]);
    const nfRoutes = [
      `/api/topics/root/messages/${toolId}`,
      `/api/topics/${delT.id}/files`,
      `/api/conversations/search?q=私有&topicId=topic-${hidden.id}`,
      "/api/topics/root/messages/99999999",
    ];
    for (const p of nfRoutes) expect((await f.get(p)).status).toBe(404);

    let hiddenRec = 0;
    await f.hub.harness.commit(async (tx) => {
      await tx.appendEntry(WorkerRecoveryEntry, f.root, {
        data: { ticketId: "rec", rootTicketId: "rec", startedAt: Date.now(), attempt: 1, runEpoch: 1 },
      });
      for (let i = 0; i < 220; i++) {
        hiddenRec = Number((await tx.appendEntry(AssistantEntry, f.root, { model: [fauxAssistantMessage([fauxText(`隐藏 ${i}`)])] })).id);
      }
    }, ctx);
    expect((await f.sq("隐藏")).items).toEqual([]);
    expect((await f.get(`/api/topics/root/messages/${hiddenRec}`)).status).toBe(404);

    const hiddenIds: number[] = [];
    for (const pfx of ["[KULO_WORKER_RELAY]", "[KULO_WORKER_WATCHDOG]"]) {
      const a = f.upload(`${pfx.includes("RELAY") ? "relay" : "watchdog"}-receipt.txt`);
      hiddenIds.push(await f.put(KuloUserEntry, { data: kUser(`${pfx} 自动回执`, [a]) }));
    }
    hiddenIds.push(await f.put(AssistantEntry, asstDraft([{ type: "thinking", thinking: "自动回执" }])));
    hiddenIds.push(await f.put(AssistantEntry, asstDraft([{ type: "toolCall", id: "po", name: "read", arguments: { path: "po.txt" } }])));
    hiddenIds.push(await f.put(ToolResultEntry, tRes("kulo_dispatch", JSON.stringify({ ticket: { id: "T-h", title: "自动回执" } }), "hd")));
    expect((await f.sq("自动回执")).items).toEqual([]);
    expect((await f.sq("receipt.txt")).items).toEqual([]);
    expect(await f.hub.listTopicFiles("root")).toMatchObject({ total: 0, items: [] });
    for (const id of hiddenIds) expect((await f.get(`/api/topics/root/messages/${id}`)).status).toBe(404);

    const visFile = f.upload("vis.txt");
    const fileId = await f.pub("", f.root, [visFile]);
    const card = await f.hub.uiCards.show(
      { title: "交互", actions: [], spec: { root: "t", elements: { t: { type: "Text", props: { text: "内容" } } } } },
      { conversationId: Number(f.root), callId: "vis-ui", topicId: "root" },
    );
    const uiId = await f.put(ContentPublicationEntry, {
      data: { parts: [{ partId: "ui-only", type: "ui", cardId: card.cardId, fallbackText: "" }], fallbackText: "" } as JsonObject,
    });
    const fMsg = (await f.hub.getTopicMessageWindow("root", fileId)).messages.find((m) => m.id === fileId);
    expect(fMsg).toMatchObject({ role: "assistant", text: "" });
    expect(fMsg?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "file", assetId: visFile.id })]));
    const uMsg = (await f.hub.getTopicMessageWindow("root", uiId)).messages.find((m) => m.id === uiId);
    expect(uMsg).toMatchObject({ role: "assistant", text: "" });
    expect(uMsg?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "ui", cardId: card.cardId })]));
    expect(await f.hub.listTopicFiles("root")).toMatchObject({ total: 1, items: [{ messageId: fileId, asset: { id: visFile.id } }] });

    const redId = await f.user("约定 protected-original-phrase");
    expect((await f.sq("protected-original-phrase")).items).toHaveLength(1);
    const baseRed = f.hub.connectionManager.redact.bind(f.hub.connectionManager);
    vi.spyOn(f.hub.connectionManager, "redact").mockImplementation((t) => baseRed(t).replaceAll("protected-original-phrase", "[已隐藏]"));
    expect((await f.sq("protected-original-phrase")).items).toEqual([]);
    expect(JSON.stringify(await f.hub.getTopicMessageWindow("root", redId))).not.toContain("protected-original-phrase");

    expect((await f.get("/api/conversations/search?q=x", { token: null })).status).toBe(401);
    expect((await f.get("/api/topics/root/files", { token: null })).status).toBe(401);
    const bad400 = [
      "/api/conversations/search?q=", "/api/conversations/search?q=x&limit=0",
      "/api/conversations/search?q=x&limit=101", "/api/conversations/search?q=x&cursor=broken",
      "/api/topics/root/messages/1.2", "/api/topics/root/messages/-1",
      "/api/topics/root/files?limit=NaN", "/api/topics/%E0/files",
      "/api/topics/%2F/files", `/api/conversations/search?q=${"a".repeat(257)}`,
    ];
    for (const r of bad400) expect((await f.get(r)).status, r).toBe(400);
    expect((await f.sq('" OR *')).items).toEqual([]);

    const fs2 = await queryFx();
    const old = await fs2.user("薄荷绿 meadow-vellum-73");
    await fs2.fill(1200);
    const proto: Conversation = Object.getPrototypeOf(fs2.hub.rootConversation);
    const origE = proto.entries;
    let readN = 0;
    const spy = vi.spyOn(proto, "entries").mockImplementation(async function (this: Conversation, ...args) {
      const p = await origE.apply(this, args);
      readN += p.items.length;
      return p;
    });
    expect((await fs2.sq("薄荷绿")).items[0]?.messageId).toBe(old);
    expect(readN).toBeGreaterThanOrEqual(1201);
    readN = 0;
    expect((await fs2.sq("无此内容")).items).toEqual([]);
    expect(readN).toBeLessThan(20);
    for (const q of ["薄", "薄荷", "薄荷绿"]) expect((await fs2.sq(q)).items[0]?.messageId).toBe(old);
    const p1 = await fs2.sq("后续", { limit: 30 });
    readN = 0;
    const p2 = await fs2.sq("后续", { limit: 30, cursor: p1.nextCursor });
    expect(p2.items).toHaveLength(30);
    expect(p2.items.every((i) => i.messageId! < p1.items.at(-1)!.messageId!)).toBe(true);
    expect(readN).toBeLessThan(450);
    const emoji = await fs2.user("结果🌿");
    expect((await fs2.sq("🌿")).items[0]?.messageId).toBe(emoji);
    fs2.hub.connectionManager.rememberSecrets(["meadow-vellum-73"]);
    expect((await fs2.sq("meadow-vellum-73")).items).toEqual([]);
    expect((await fs2.sq("[已隐藏]")).items[0]?.messageId).toBe(old);
    spy.mockRestore();

    const t = await fs2.hub.createTopic("暖色旧稿");
    const a = fs2.hub.uploads.saveUpload({ name: "暖色草案.txt", mimeType: "text/plain", bytes: Buffer.from("ex"), ownerId: "local" });
    const pubId = await fs2.pub("交付", t.conversationId as ConversationId, [a]);
    expect((await fs2.sq("暖色", { limit: 1 })).items[0]).toMatchObject({ kind: "topic", topicId: t.id });
    expect(await fs2.hub.listTopicFiles(t.id)).toMatchObject({ total: 0 });
    expect((await fs2.sq(a.name)).items).toEqual([]);
    fs2.hub.uploads.bindAttachments([a], `conversation:${t.conversationId}`, "local");
    expect((await fs2.sq(a.name)).items[0]?.messageId).toBe(pubId);
    expect(await fs2.hub.listTopicFiles(t.id)).toMatchObject({ total: 1, items: [{ messageId: pubId }] });
    const oldCur = (await fs2.sq("暖色", { limit: 1 })).nextCursor;
    await fs2.hub.patchTopic(t.id, { title: "冷色新稿" });
    await expect(fs2.sq("暖色", { limit: 1, cursor: oldCur })).rejects.toMatchObject({ status: 409 });
    expect((await fs2.sq(a.name)).items[0]?.topicTitle).toBe("冷色新稿");
    await fs2.hub.deleteTopic(t.id);
    expect((await fs2.sq(a.name)).items).toEqual([]);

    const fAb = await queryFx();
    const keepId = await fAb.user("保留历史");
    await fAb.fill(510);
    const ac = new AbortController();
    const starts: number[] = [];
    const abSpy = vi.spyOn(proto, "entries").mockImplementation(async function (this: Conversation, ...args) {
      if (args[0].order === "ascending" && args[0].minEntryId !== undefined) {
        starts.push(Number(args[0].minEntryId));
        if (starts.length === 2) ac.abort(new Error("replaced"));
      }
      return origE.apply(this, args);
    });
    await expect(fAb.hub.searchConversations({ query: "新搜索" }, withAbortSignal(ac.signal, ctx))).rejects.toThrow();
    const prevS = starts[0]!;
    starts.length = 0;
    await fAb.sq("新搜索词");
    expect(starts[0]).toBeGreaterThan(prevS);
    abSpy.mockRestore();
    await fAb.close();
    const re = await queryFx(fAb.stateDir);
    expect((await re.sq("保留历史")).items[0]?.messageId).toBe(keepId);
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
    return {
      ...f,
      deliver: (m: ReliableClientMessage) => f.hub.deliverClientMessage(m),
      view: () => f.hub.getTopicView("root"),
      detail: (id: string) => f.hub.inspectTicketDetail(id),
    };
  };

  it("validates reply references, quotes to model, handles queues/workers/redaction, and keeps timestamps", async () => {
    const bad = [
      null, [], {}, { ...replyTo, messageId: 1.5 }, { ...replyTo, messageId: Number.MAX_SAFE_INTEGER + 1 },
      { ...replyTo, role: "system_note" }, { ...replyTo, role: ["assistant"] },
      { ...replyTo, text: "  " }, { ...replyTo, text: "x".repeat(8001) },
    ];
    for (const inv of bad) {
      expect(() => validateReliableClientMessage({ ...chatMsg("bad"), replyTo: inv } as unknown as ReliableClientMessage)).toThrow();
    }

    const inputs: string[] = [];
    const f = await replyFx((r) => {
      inputs.push(JSON.stringify(r.messages));
      return textTurn("收到");
    });
    await f.deliver(chatMsg("reply-once"));
    await waitFor(async () => {
      const v = await f.view();
      return !v.live.busy && v.messages.some((m) => m.role === "user") ? v : null;
    });
    expect((await f.view()).messages.find((m) => m.role === "user")).toMatchObject({ text: "继续说明", replyTo });
    expect(inputs.join("\n")).toContain("原消息第一行");
    expect(inputs.join("\n")).toContain("回复消息：assistant #42");
    await rejCode(f.hub.sendUserMessage("new", { replyTo: { ...replyTo, text: "" } }), "invalid_message");
    await rejCode(f.hub.steerTicket({ ticketId: "m", commandId: "bad", text: "new", replyTo: { ...replyTo, text: "" } }), "invalid_message");
    expect((await f.view()).messages.filter((m) => m.role === "user")).toHaveLength(1);

    const synth = "synthetic-reply-credential";
    const baseR = f.hub.connectionManager.redact.bind(f.hub.connectionManager);
    vi.spyOn(f.hub.connectionManager, "redact").mockImplementation((t) => baseR(t).replaceAll(synth, "[已隐藏]"));
    const prevIn = inputs.length;
    await f.deliver({ ...chatMsg("red-reply"), replyTo: { ...replyTo, text: `原消息 ${synth}` } });
    await waitFor(() => inputs.length > prevIn);
    expect(inputs.slice(prevIn).join("\n")).not.toContain(synth);
    expect((await f.view()).messages.find((m) => m.requestId === "red-reply")?.replyTo?.text).toBe("原消息 [已隐藏]");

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
    expect(det.transcript.find((i) => i.replyTo)).toMatchObject({ text: "【主控补充引导】\n按此推进", replyTo });
    expect(det.ticket.resumePrompt).toContain("原消息第一行");
    expect(det.ticket.resumePrompt).toContain("按此推进");
    await expect(f.deliver(steer)).resolves.toMatchObject({ deduplicated: true });
    expect((await f.detail(tk.id)).transcript.filter((i) => i.replyTo)).toHaveLength(1);
    await f.close();

    const re = await replyFx(undefined, f.stateDir);
    expect((await re.view()).messages.find((m) => m.role === "user")).toMatchObject({ text: "继续说明", replyTo });
    await expect(re.deliver(chatMsg("reply-once"))).resolves.toMatchObject({ deduplicated: true });
    await rejCode(re.deliver({ ...chatMsg("reply-once"), replyTo: { ...replyTo, messageId: 43 } }), "request_intent_conflict");
    const pers = await re.detail(tk.id);
    expect(pers.transcript.find((i) => i.replyTo)?.replyTo).toEqual(replyTo);
    expect(pers.ticket.resumePrompt).toContain("原消息第二行");

    const fq = await replyFx(async (_r, call) => {
      await new Promise<void>((res) => {
        if (call.options?.signal?.aborted) res();
        else call.options?.signal?.addEventListener("abort", () => res(), { once: true });
      });
      return fauxAssistantMessage("", { stopReason: "aborted" });
    });
    await fq.deliver({ type: "chat.send", content: "先处理", requestId: "held-1" });
    const queued = { ...chatMsg("queued-reply"), replyTo: { ...replyTo, messageId: -123 } };
    await fq.deliver(queued);
    const qMsg = await waitFor(async () => (await fq.view()).messages.find((m) => m.requestId === "queued-reply"));
    expect(qMsg).toMatchObject({ text: queued.content, replyTo: queued.replyTo, delivery: "queued" });
    await fq.hub.harness.commit((tx) => tx.retireDoc(DeliveryReceiptDoc, clientDeliveryIntent(queued)!.key), ctx);
    await rejCode(fq.deliver({ ...queued, replyTo: { ...queued.replyTo, text: "另一引用" } }), "request_intent_conflict");
    await expect(fq.deliver(queued)).resolves.toMatchObject({ deduplicated: true });

    let release: (() => void) | undefined;
    const wIn: string[] = [];
    const fr = await replyFx(async (r, call) => {
      wIn.push(JSON.stringify(r.messages));
      if (wIn.length === 1) {
        await new Promise<void>((res) => {
          release = res;
          if (call.options?.signal?.aborted) res();
          else call.options?.signal?.addEventListener("abort", () => res(), { once: true });
        });
      }
      return textTurn("已收到");
    });
    const runTk = await fr.hub.dispatchTicket({ commandId: "run", title: "运行", goal: "执行", scope: fr.stateDir, role: "coder" });
    await waitFor(() => Boolean(release));
    await fr.deliver({ type: "ticket.steer", commandId: "run-reply", ticketId: runTk.id, text: "按原文改", replyTo });
    release!();
    await waitFor(async () => {
      const d = await fr.detail(runTk.id);
      return d.transcript.find((i) => i.replyTo) && wIn.join("\n").includes("原消息第一行") ? d : null;
    });
    expect((await fr.detail(runTk.id)).transcript.find((i) => i.replyTo)).toMatchObject({ text: "【主控补充引导】\n按原文改", replyTo });

    const tsEntries = [
      { id: 11, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "请求", timestamp: 1794815816477 }] },
      { id: 12, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "回复" }], timestamp: 1794815816482 }] },
      { id: 21, conversationId: 1, kind: "kulo.content_publication", data: { parts: [], fallbackText: "发布", createdAt: 1794815816490 } },
      { id: 22, conversationId: 1, kind: "kulo.content_publication", data: { parts: [], fallbackText: "早期" } },
    ] as unknown as EntryRecord[];
    expect(extractDisplayMessages(tsEntries).map((m) => m.createdAt)).toEqual([1794815816477, 1794815816482, 1794815816490, undefined]);
  });

  it("bounds settings snapshots, identity backups, and Skill version retention", async () => {
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, ctx);
    registerCleanup(() => h.close(ctx));
    await h.commit(async (tx) => {
      await tx.doc(KuloSettingsDoc);
    }, ctx);
    const doc = structuredClone(await h.snapshot(KuloSettingsDoc, ctx)) as KuloDurableSettings;
    for (let i = 0; i < 45; i++) {
      applySettingsBlockUpdate(doc, "presentation", doc.revisions.presentation, { agentName: `A${i}`, workbenchName: "W" });
    }
    expect(doc.snapshots).toHaveLength(40);
    for (let i = 0; i < 55; i++) {
      const tgt = doc.snapshots.at(-1)!;
      rollbackSettingsToSnapshot(doc, tgt.revision, doc.globalRevision);
      expect(doc.presentation.agentName).toBe(tgt.previousState.presentation.agentName);
      expect(doc.snapshots).toHaveLength(40);
      expect(doc.snapshots.at(-1)!.revision).toBe(doc.globalRevision);
    }
    const rev = doc.globalRevision;
    expect(() => rollbackSettingsToSnapshot(doc, doc.snapshots.at(-1)!.revision, rev - 1)).toThrow("变动");
    expect(doc.globalRevision).toBe(rev);

    const d1 = useTempDir("kulo-id-bak-");
    const pinned: string[] = [];
    let prunes = 0;
    const idF = new KuloIdentityFiles(() => ({ directory: d1, directoryRevision: 1 }), {
      retention: {
        maxBackups: 3,
        protectedBackupIds: () => {
          prunes += 1;
          return pinned;
        },
      },
    });
    const initRel = await idF.read("relationship.md");
    expect(prunes).toBe(0);
    let saved = await idF.saveRelationship({ expected: initRel.version, content: "Rev 0", summary: "Init" });
    pinned.push(saved.backupId!);
    for (let r = 1; r < 7; r++) {
      saved = await idF.saveRelationship({ expected: saved.version, content: `Rev ${r}`, summary: "Upd" });
    }
    const bakDir = path.join(d1, "backups", "identity");
    const baks = fs.readdirSync(bakDir).filter((e) => e.endsWith(".bak"));
    expect(baks).toHaveLength(3);
    expect(baks).toEqual(expect.arrayContaining([pinned[0], saved.backupId]));
    expect((await idF.readBackup("relationship.md", pinned[0]!)).previouslyMissing).toBe(true);
    const pBefore = prunes;
    await idF.read("relationship.md");
    expect((await idF.saveRelationship({ expected: saved.version, content: "Rev 6", summary: "Noop" })).unchanged).toBe(true);
    expect(prunes).toBe(pBefore);
    const out = path.join(d1, "outside.txt");
    fs.writeFileSync(out, "Keep.");
    const link = saved.backupId!.replace(/\.[a-f0-9]{32}\.bak$/, `.${"f".repeat(32)}.bak`);
    fs.symlinkSync(out, path.join(bakDir, link));
    fs.writeFileSync(path.join(bakDir, "user-notes.txt"), "Unknown.");
    expect((await idF.saveRelationship({ expected: saved.version, content: "Rev 7", summary: "Upd" })).backupId).toBeTruthy();
    expect(fs.lstatSync(path.join(bakDir, link)).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(out, "utf8")).toBe("Keep.");
    expect(fs.readFileSync(path.join(bakDir, "user-notes.txt"), "utf8")).toBe("Unknown.");

    const d2 = useTempDir("kulo-id-bytes-");
    const idB = new KuloIdentityFiles(() => ({ directory: d2, directoryRevision: 1 }), { retention: { maxBytes: 6_000 } });
    let exp = (await idB.read("relationship.md")).version;
    for (let r = 0; r < 7; r++) {
      exp = (await idB.saveRelationship({ expected: exp, content: `${r}`.padEnd(2_000, "x"), summary: "Upd" })).version;
    }
    const bDir2 = path.join(d2, "backups", "identity");
    const ents2 = fs.readdirSync(bDir2);
    expect(ents2.filter((e) => e.endsWith(".bak"))).toHaveLength(2);
    expect(ents2.reduce((s, e) => s + fs.statSync(path.join(bDir2, e)).size, 0)).toBeLessThanOrEqual(6_000);

    async function skillsFx(retention?: KuloSkillsOptions["retention"]) {
      const dir = useTempDir("kulo-sk-");
      const stateDir = path.join(dir, "state");
      const sh = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, ctx);
      registerCleanup(() => sh.close(ctx));
      const skills = new KuloSkills({ harness: sh, stateDir, retention });
      await skills.initialize();
      const src = path.join(dir, "src");
      fs.mkdirSync(src);
      const write = (rev: number) =>
        fs.writeFileSync(path.join(src, "SKILL.md"), `---\nname: retained-example\ndescription: W.\n---\nRevision ${rev}\n`);
      write(0);
      const rec = (await skills.manage({ action: "import", source: src, commandId: "import" }))
        .skills.find((e) => e.source === "local")!;
      const update = async (rev: number) => {
        write(rev);
        await skills.manage({ action: "update", id: rec.id, commandId: `u-${rev}` });
      };
      const verDir = (ver: string) => path.join(stateDir, "skills", "packages", rec.id, ver);
      const read = (ver?: string) => skills.read(rec.id, "SKILL.md", "worker", ver);
      const snap = async () => (await sh.snapshot(KuloSkillsDoc, ctx))!.skills[rec.id]!;
      return { dir, stateDir, sh, skills, rec, write, update, verDir, read, snap };
    }

    const f1 = await skillsFx({ maxVersionsPerSkill: 3 });
    const rel = f1.skills.retainVersion(f1.rec.id, f1.rec.version);
    for (let r = 1; r < 7; r++) await f1.update(r);
    expect(await f1.read(f1.rec.version)).toContain("Revision 0");
    expect(Object.keys((await f1.snap()).versions)).toHaveLength(4);
    rel();
    rel();
    await f1.skills.manage({ action: "disable", id: f1.rec.id, commandId: "dis" });
    expect(fs.existsSync(f1.verDir(f1.rec.version))).toBe(false);
    const cl = await f1.snap();
    expect(Object.keys(cl.versions)).toHaveLength(3);
    expect(cl.order).not.toContain(f1.rec.version);
    await f1.skills.manage({ action: "enable", id: f1.rec.id, commandId: "en" });
    await rejCode(f1.read(f1.rec.version), "skill_version_not_found");
    const rb = await f1.skills.manage({ action: "rollback", id: f1.rec.id, commandId: "rb" });
    expect(await f1.read()).toContain("Revision 5");
    expect(rb.skills.find((e) => e.id === f1.rec.id)?.enabled).toBe(true);

    const f2 = await skillsFx({ maxVersionsPerSkill: 4 });
    fs.writeFileSync(path.join(f2.verDir(f2.rec.version), "user-notes.txt"), "Keep unknown.");
    const out2 = path.join(f2.dir, "outside");
    fs.mkdirSync(out2);
    fs.writeFileSync(path.join(out2, "keep.txt"), "Keep outside.");
    const unk = "f".repeat(64);
    fs.symlinkSync(out2, f2.verDir(unk));
    for (let r = 1; r < 6; r++) await f2.update(r);
    const s2 = await f2.snap();
    expect(s2.versions[f2.rec.version]).toBeUndefined();
    expect(s2.retired?.[f2.rec.version]).toBeDefined();
    expect(fs.readFileSync(path.join(f2.verDir(f2.rec.version), "user-notes.txt"), "utf8")).toBe("Keep unknown.");
    expect(fs.lstatSync(f2.verDir(unk)).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(out2, "keep.txt"), "utf8")).toBe("Keep outside.");

    const f3 = await skillsFx({ maxVersionsPerSkill: 3 });
    await rejCode(f3.skills.readBytes(f3.rec.id, "missing.md", "worker", f3.rec.version), "skill_resource_not_found");
    for (let r = 1; r < 5; r++) await f3.update(r);
    expect(fs.existsSync(f3.verDir(f3.rec.version))).toBe(false);

    const refs: Array<{ id: string; version: string }> = [];
    let evts = 0;
    const f4 = await skillsFx({
      maxVersionsPerSkill: 3,
      protectedVersions: () => {
        evts += 1;
        return refs;
      },
    });
    refs.push({ id: f4.rec.id, version: f4.rec.version });
    for (let r = 1; r < 5; r++) await f4.update(r);
    evts = 0;
    await f4.skills.snapshot();
    await f4.skills.catalog("worker");
    await f4.read();
    await f4.skills.initialize();
    expect(evts).toBe(0);
    expect(await f4.read(f4.rec.version)).toContain("Revision 0");

    const f5 = await skillsFx();
    const st5 = (await f5.sh.snapshot(KuloSkillsDoc, ctx))!;
    const used = Object.values(st5.skills).reduce(
      (a, sk) => a + Object.values(sk.versions).reduce((b, v) => b + Object.values(v.files).reduce((c, fl) => c + fl.size, 0), 0),
      0,
    );
    const lim = new KuloSkills({ harness: f5.sh, stateDir: f5.stateDir, retention: { maxTotalBytes: used + 1 } });
    await lim.initialize();
    const before = await lim.snapshot();
    f5.write(1);
    await rejCode(lim.manage({ action: "update", id: f5.rec.id, commandId: "big" }), "skill_history_full");
    expect(await lim.snapshot()).toEqual(before);
    expect(fs.readdirSync(path.dirname(f5.verDir(f5.rec.version)))).toEqual([f5.rec.version]);
    expect(await lim.read(f5.rec.id, "SKILL.md", "worker")).toContain("Revision 0");
  });
});
