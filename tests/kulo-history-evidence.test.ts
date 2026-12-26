import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { createMainBrainAutoRecall } from "../packages/hub/src/main-brain-auto-recall.js";
import { AuthorizedHistoryIndex } from "../packages/hub/src/authorized-history-index.js";
import type { HistorySourceAccess } from "../packages/hub/src/authorized-history-access.js";
import { historyQuery } from "../packages/hub/src/history-relevance.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { createHubFixture, contentText, sendAndWait, textTurn } from "./helpers/hub-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
async function fixture() {
  const prompts: string[] = [];
  const f = await createHubFixture({ orchestrator: ctx => {
    const prompt = ctx.messages.filter(m => m.role === "user").map(m => contentText(m.content)).join("\n");
    prompts.push(prompt);
    return prompt.includes("user_history") ? "助手回显：浅蓝信封。" : "收到。";
  } });
  const { hub } = f, bm = hub.memoryRuntime.builtinMemory, history = bm.history;
  const auto = createMainBrainAutoRecall({ harness: hub.harness, builtinMemory: bm });
  const topic = await hub.createTopic("追问");
  const append = (cid: number, texts: string[], finish = true, extra: JsonObject = {}) =>
    hub.harness.commit(async tx => {
      let last = 0;
      for (const text of texts) {
        const now = Date.now();
        last = Number((await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
          data: { kuloContentVersion: 1, text, attachments: [], createdAt: now, projectScope: null, ...extra },
          model: [{ role: "user", content: text, timestamp: now }],
        })).id);
        if (finish) await tx.appendEntry(assistant, cid as ConversationId, { data: {}, model: [textTurn("收到")] });
      }
      return last;
    }, BG);
  const context = async (query: string, extra: JsonObject = {}) => auto({
    conversationId: topic.conversationId, topicId: topic.id,
    inputEntryIds: [await append(topic.conversationId, [query], false, extra)],
  });
  const ask = async (text: string, project?: string) => {
    const t = await hub.createTopic("提问", BG, project);
    await sendAndWait(hub, text, { topicId: t.id });
    return { prompt: prompts.at(-1)!, t };
  };
  return { ...f, history, append, context, ask, topic };
}

describe("built-in original evidence", () => {
  it("locates an older intersection even after every individual term's candidate list fills up", async () => {
    const f = await fixture(), topic = await f.hub.createTopic("移居安排");
    const fact = "Our finalized relocation budget is 9320.";
    const noise = Array.from({ length: 128 }, (_, i) =>
      [`We finalized a budget for hiking ${i}.`, `The relocation materials are packed ${i}.`]).flat();
    await f.append(topic.conversationId, [fact, ...noise], false);
    await f.history.drain();
    const query = "finalized relocation budget";
    const search = (after?: number) => f.history.search(f.topic.conversationId, { query, limit: 4, after });
    const first = (await search()).matches[0]!;
    expect(first.excerpt).toBe(fact);
    expect((await search(first.createdAt + 1)).matches.some(m => m.excerpt === fact)).toBe(false);
    expect(await f.context("What was my finalized relocation budget?")).toContain(fact);
    await f.hub.deleteTopic(topic.id);
    expect((await search()).matches).toEqual([]);
  });

  it("finds the answer to a Chinese recall question with or without punctuation, preserving literal search", async () => {
    const f = await fixture();
    const answer = "出差上海的时候，我住在云海酒店。", question = "我上次出差住在哪家酒店";
    const topic = await f.hub.createTopic("差旅");
    await f.append(topic.conversationId, [answer, question + "？", question], false);
    await f.history.drain();
    for (const query of [question, question + "？"]) {
      const page = await f.history.search(f.topic.conversationId, { query });
      expect(page.matches.map(m => m.excerpt)).toEqual([answer]);
    }
    const literal = await f.history.search(f.topic.conversationId, { query: question, mode: "phrase" });
    expect(literal.matches.map(m => m.excerpt)).toEqual([question, question + "？"]);
  });

  it("keeps unpunctuated statements with Chinese indefinite pronouns searchable verbatim", async () => {
    const f = await fixture();
    const source = await f.hub.createTopic("安排");
    const statements = ["我怎么都行", "我什么都没买", "我什么都能吃", "谁都能参加", "我上次什么也没买", "我之前谁也没告诉"];
    await f.append(source.conversationId, statements, false);
    await f.history.drain();
    for (const query of statements) {
      const matches = (await f.history.search(f.topic.conversationId, { query })).matches;
      expect(matches.map(m => m.excerpt)).toEqual([query]);
    }
  });

  it("uses the same authorized user source in direct and external chats and never indexes an uncited echo", async () => {
    const f = await fixture();
    const src = await f.hub.createTopic("交接");
    const fact = "书架最上层的获奖证书放在浅蓝信封。";
    await f.append(src.conversationId, [fact]);
    await f.history.drain();
    const query = "我把获奖证书放在哪儿了？";
    const { prompt, t } = await f.ask(query);
    expect(prompt).toContain(fact);
    const ref = prompt.match(/#kulo-source-([a-f0-9]+)/)?.[1]!;
    expect(await f.history.original({ ref }, t.id)).toMatchObject({ text: fact, role: "user" });
    const next = await f.context(query);
    expect(next).toContain(fact);
    const context = await (await f.hub.harness.conversation(t.conversationId as ConversationId, BG))!.context(BG);
    expect(JSON.stringify(context.entries)).not.toContain(fact);
    const replay = await f.hub.harness.snapshot(TurnContextDoc, t.conversationId as ConversationId, BG);
    expect(replay?.lease).toBeDefined();
    expect(JSON.stringify(replay)).not.toContain(fact);
    expect(JSON.stringify(replay)).not.toContain("user_history");
    await f.history.drain();
    await f.hub.deleteTopic(src.id);
    await f.history.drain();
    expect((await f.history.search(t.conversationId, { query: "浅蓝信封" })).matches).toEqual([]);
    await expect(f.history.original({ ref })).rejects.toMatchObject({ status: 403 });
    expect(await f.context(query)).toBeUndefined();
  });

  it("ranks before limiting noisy matches and includes a subjectless correction from the same topic", async () => {
    const f = await fixture();
    const src = await f.hub.createTopic("安排");
    await f.append(src.conversationId, ["春季募捐晚会定在红叶厅。", "后来改到白云厅。"]);
    await f.append(src.conversationId, Array.from({ length: 145 }, (_, i) => "春季晚会散场车辆编号 " + i));
    await f.history.drain();
    const evidence = await f.context("春季募捐晚会最后定在哪里？");
    expect(evidence).toContain("白云厅");
    expect(evidence).toContain("红叶厅");
    expect(evidence).not.toContain("散场车辆");
    const search = (mode?: "phrase" | "keywords") => f.history.search(f.topic.conversationId, { query: "募捐 晚会", mode });
    expect((await search()).matches).toHaveLength(1);
    expect((await search("phrase")).matches).toEqual([]);
    expect((await search("keywords")).matches).toHaveLength(1);
  });

  it("does not infer personal facts from generic attributes, private inputs or a different scope", async () => {
    const f = await fixture();
    const src = await f.hub.createTopic("收藏");
    await f.append(src.conversationId, ["邻居的名字叫安安。", "那辆自行车停在海湾。"]);
    await f.history.drain();
    expect(await f.context("我家猫的名字叫什么？")).toBeUndefined();
    expect(await f.context("谢谢")).toBeUndefined();
    const q = "上次我的单车停在哪里？";
    expect(await f.context(q, { privateContext: true })).toBeUndefined();
    expect(await f.context(q, { excludeFromMemory: true })).toBeUndefined();
    expect(await f.context(q)).toContain("海湾");
    await f.hub.harness.commit(async tx => {
      (await tx.doc(KuloProjectsDoc)).projects.demo = {
        id: "demo", name: "项目", deviceId: "local", directoryId: "dir", workspaceDir: "/projects/demo",
        revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1, notes: "",
      };
    }, BG);
    expect((await f.ask(q, "demo")).prompt).not.toContain("海湾");
    await f.history.setEnabled(false, (await f.history.options()).revision);
    expect(await f.context(q)).toBeUndefined();
  });

  it("ignores repeated questions and retrieves literal identifiers without interpreting them as FTS syntax", async () => {
    const f = await fixture();
    const src = await f.hub.createTopic("交接");
    const q = "我上次去学校参加活动的时候把自行车停放在哪里了？";
    await f.append(src.conversationId, ["自行车停放在东门。", "代号 ALPHA_77 使用紫色。", q, q]);
    await f.history.drain();
    expect(await f.context(q)).toContain("东门");
    expect(await f.context("我之前选的 ALPHA_77 用什么颜色？")).toContain("紫色");
    expect(await f.context("代号 ALPHA_77 用什么颜色？")).toContain("紫色");
  });

  it("recognizes follow-ups with an implied subject, including durations", async () => {
    const f = await fixture();
    const src = await f.hub.createTopic("排练");
    await f.append(src.conversationId, ["合唱团排练唱的是《春天》。", "舞台灯光每隔六分钟切换一次。"]);
    await f.history.drain();
    expect(await f.context("合唱团排练唱的是什么？")).toContain("春天");
    expect(await f.context("合唱团唱的歌名来着")).toContain("春天");
    expect(await f.context("舞台灯光每隔多久切换？")).toContain("六分钟");
  });

  it("brings the user's own words ahead of an assistant embellishment without dropping either page", async () => {
    const f = await fixture();
    const src = await f.hub.createTopic("展览");
    const original = "画展在玉兰厅。";
    await f.append(src.conversationId, [original], false);
    await f.hub.harness.commit(async tx => {
      await tx.appendEntry(assistant, src.conversationId as ConversationId, {
        data: {}, model: [textTurn("画展在玉兰厅，开幕时间是周六。")],
      });
    }, BG);
    await f.history.drain();
    const q = { query: "画展", limit: 1 };
    const first = await f.history.search(f.topic.conversationId, q);
    expect(first.matches).toMatchObject([{ role: "user", excerpt: original }]);
    expect(first.nextCursor).toBeTruthy();
    const next = await f.history.search(f.topic.conversationId, { ...q, cursor: first.nextCursor });
    expect(next.matches).toMatchObject([{ role: "assistant" }]);
    expect(next.nextCursor).toBeUndefined();
  });

  it("bounds escaped excerpts and omits temporary exceptions and conflicting preferences for current defaults", async () => {
    const f = await fixture();
    const src = await f.hub.createTopic("原话");
    await f.append(src.conversationId, Array.from({ length: 4 }, (_, n) => '行程记录' + n + '"'.repeat(160)));
    await f.ask("记住我平时订票要靠窗，这次坐过道");
    await f.ask("记住我喝咖啡不加糖");
    await f.ask("以后我喝咖啡要加糖");
    await f.history.drain();
    const frame = await f.context("我之前的行程记录是什么？");
    expect(frame).toContain("行程记录");
    expect(frame!.length).toBeLessThanOrEqual(800);
    expect(frame).toMatch(/<\/recalled_memory>$/);
    expect(await f.context("我喝咖啡一般加糖吗？")).toBeUndefined();
    expect(await f.context("我平时订票哪个座位？")).toBeUndefined();
    expect(await f.context("我之前关于订票的原话？")).toContain("这次坐过道");
  });

  it("backfills the new index without resetting links and scrubs revoked terms including SQLite unused space", () => {
    const dir = useTempDir("history-upgrade-");
    const file = path.join(dir, "authorized-history.sqlite");
    const src = { cid: 1, version: "a", topic: {} } as HistorySourceAccess;
    const other = { cid: 2, version: "b", topic: {} } as HistorySourceAccess;
    const row = (id: number, text: string) => ({ id, start: id, end: id, createdAt: id, text, role: "user" as const });
    let index = new AuthorizedHistoryIndex(dir);
    const query = historyQuery("alpha_77")!;
    const key = "orangesatellite1885";
    index.write(src, 1, [row(1, "alpha_77")]);
    const match = index.related([src], query, 1, new Set())[0]!;
    const ref = index.link(match, 1, "personal", "current", 0);
    index.close();
    const old = new DatabaseSync(file);
    old.exec("DROP TRIGGER remove_lexemes; DROP TABLE lexemes; PRAGMA user_version=0");
    old.close();
    index = new AuthorizedHistoryIndex(dir);
    index.reconcile([src]);
    expect(index.backfill()).toBe(false);
    expect(index.resolve(ref)).toMatchObject({ cid: 1, eid: 1 });
    expect(index.related([src], query, 1, new Set())).toHaveLength(1);
    index.write(other, 1000, Array.from({ length: 999 }, (_, i) => row(i + 2, key + " 讨论会议室安排和采购目录 " + i)));
    const search = () => index.related([src, other], historyQuery(key)!, 3, new Set());
    expect(search().length).toBeGreaterThan(0);
    index.reconcile([src]);
    expect(search()).toEqual([]);
    index.close();
    for (const name of fs.readdirSync(dir).filter(n => n.startsWith("authorized-history.sqlite"))) {
      expect(fs.readFileSync(path.join(dir, name)).includes(key)).toBe(false);
    }
  });
});
