import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import type { MemoryHistoryScope, ProjectRecord } from "@kulo/protocol";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { AUTO_RECALL_MS, withinRecallBudget } from "../packages/hub/src/auto-recall-budget.js";
import { rankAndFoldAuthorizedCandidates, tokenizeForMemoryFts, type ScorableMemoryRow } from "../packages/hub/src/builtin-memory-store.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

// Question, search arguments (same for all four paths), gold quote, partition, date constraint.
// This measures evidence retrieval. It does not grade the model's query construction or answer.
type Partition = "personal" | "archive" | "a" | "b";
type Case = [string, string, string, Partition?, ("early" | "late")?];
const primary: Case[] = [
  ["之前约好了周会几点？", "周会", "周会先定九点", "personal", "early"],
  ["后来周会时间改成几点了？", "周会", "周会改到十点", "personal", "late"],
  ["我平常买火车票选哪个座位？", "火车票", "火车票通常选靠窗"],
  ["这次临时坐哪里？", "火车票 临时", "火车票临时选过道"],
  ["周五简报最终用什么语言？", "简报 语言", "简报语言改用中文"],
  ["设计评审发给谁？", "设计评审", "设计评审发送给设计组"],
  ["归档的南京旅行在哪集合？", "南京 集合", "南京旅行集合点在南站", "archive"],
  ["入住选了哪天？", "入住", "入住选周日", "archive"],
  ["当时从哪条登山线走的？", "登山线", "登山线决定沿东坡上山", "archive"],
  ["长笔记最后确定了哪家书店？", "读书会", "读书会选青山书店", "archive"],
  ["长笔记开头的版本号是多少？", "校样版本", "校样版本是 V3_02", "archive"],
  ["同名项目甲如何发布？", "发布窗口", "发布窗口定在星期二", "a"],
  ["同名项目乙如何发布？", "发布窗口", "发布窗口定在星期六", "b"],
  ["甲的验收需要多少人？", "验收 人", "接口验收需要两人核对", "a"],
  ["乙的验收需要多少人？", "验收 人", "接口验收需要三人核对", "b"],
  ["字体采用哪一套？", "字体", "字体采用系统默认", "a"],
  ["按钮现在叫什么？", "按钮", "按钮文案改为继续", "b"],
  ["测试脚本放在哪个目录？", "测试脚本", "测试脚本放在 checks 目录", "a"],
  ["纪念册封面改成了什么颜色？", "纪念册 封面", "纪念册换成了绿色封面"],
  ["猫砂送到哪里？", "猫砂", "猫砂放门口"],
  ["上次订的咖啡是哪一种？", "咖啡", "咖啡选无糖拿铁"],
  ["自行车存在哪里？", "自行车", "自行车停在东侧车棚"],
  ["相机镜头焦距怎么定？", "镜头 焦距", "相机镜头焦距定在五十毫米"],
  ["按什么方式寄行李？", "行李", "行李走普通快递"],
  ["拍照选在什么时候？", "拍照", "拍照约在日落前", "archive"],
  ["机票最初选的是哪趟？", "机票", "机票先订早班", "archive", "early"],
  ["最后机票怎么变了？", "机票", "机票改为晚班", "archive", "late"],
  ["周末读哪本书？", "周末 阅读", "周末阅读选城南旧事"],
  ["雨伞放在哪里？", "雨伞", "雨伞留在车上"],
  ["会议室要带什么设备？", "会议室", "会议室需要带投影仪"],
  ["返程车票的车次有记录吗？", "返程车次", ""],
  ["项目甲是否有乙的按钮文案？", "按钮文案", "", "a"],
  ["个人记录里有项目发布时间吗？", "发布窗口", ""],
  ["无障碍验收是否有结论？", "无障碍验收", "", "b"],
];
// Held-out vocabulary and paraphrases. No parameter tuning on this set.
const extra: Case[] = [
  ["排练在哪？", "排练场地", "排练地点在礼堂"],
  ["露营用的帐篷谁带？", "露营 帐篷", "帐篷由小许带去营地"],
  ["去机场乘什么？", "机场交通", "去机场坐地铁"],
  ["预算上限呢？", "预算上限", "预算最多两千元", "a"],
  ["何时交稿？", "交稿", "交稿日定在月底", "b"],
  ["花束是什么颜色？", "花束", "花束用浅黄色"],
  ["谁去接站？", "接站", "由阿诚负责接站", "archive"],
  ["博物馆预约哪天？", "博物馆", "博物馆约了周三", "archive"],
  ["接口重试几次？", "重试", "接口最多重试三次", "a"],
  ["谁来写脚本？", "写脚本", "脚本交给小张编写", "b"],
  ["球场门票多少钱？", "球场门票", ""],
  ["有无滑雪记录？", "滑雪", "", "archive"],
];

const day = Date.UTC(2026, 3, 10);
const project = (id: string): ProjectRecord => ({
  id, name: "同名项目", deviceId: "local", directoryId: "dir-" + id, workspaceDir: "/test/" + id,
  revision: 1, grantRevision: 2, createdAt: 1, updatedAt: 1, notes: "",
});
const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const methods = ["legacy", "incremental", "hybrid", "reranked"] as const;
const timers = () => ({ legacy: [] as number[], incremental: [] as number[], hybrid: [] as number[], reranked: [] as number[] });
export function timing(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const ms = (p: number) => +sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(2);
  return { n: values.length, p50: ms(.5), p95: ms(.95) };
}

type Source = { id: string; text: string; at: number; ref: string; partition: Partition };
// Local lexical vectors only. No downloads, embeddings from third parties or access to unapproved conversations.
function vectors(sources: Source[]) {
  const tokens = (text: string) => new Set(tokenizeForMemoryFts(text, 2048));
  const freq = new Map<string, number>();
  for (const item of sources) for (const token of tokens(item.text)) freq.set(token, (freq.get(token) ?? 0) + 1);
  const encode = (text: string) => {
    const weights = [...tokens(text)].map(t => [t, 1 + Math.log((1 + sources.length) / (1 + (freq.get(t) ?? 0)))] as const);
    const norm = Math.hypot(...weights.map(([, w]) => w));
    return new Map(weights.map(([t, w]) => [t, w / norm]));
  };
  return { encode, rows: sources.map(s => ({ ...s, vector: encode(s.text) })) };
}
function hybrid(index: ReturnType<typeof vectors>, query: string, textIds: string[], after = 0, before = Infinity) {
  const q = index.encode(query);
  const eligible = index.rows.filter(s => s.at >= after && s.at < before);
  const sims = eligible.map(r => ({ id: r.id, score: [...q].reduce((n, [k, w]) => n + w * (r.vector.get(k) ?? 0), 0) }))
    .filter(r => r.score > 0).sort((a, b) => b.score - a.score);
  const ft = new Map(textIds.map((id, i) => [id, i + 1]));
  const vec = new Map(sims.slice(0, 20).map((r, i) => [r.id, i + 1]));
  const rows: ScorableMemoryRow[] = eligible.filter(s => ft.has(s.id) || vec.has(s.id)).map(s => ({
    id: s.id, bank: "private", scope_kind: "global", project_id: null, topic_id: null, content_hash: s.text,
    content: s.text, category: "fact", durability: "permanent", evidence_level: "user_decision",
    importance: 1, embedding: null, created_at: s.at, updated_at: s.at,
  }));
  return rankAndFoldAuthorizedCandidates({ rows, ftsRankMap: ft, vecRankMap: vec, exactHitIds: new Set(),
    effectiveProjectById: new Map(), bank: "private", callerRole: "router", limit: 20, now: day });
}
function sizes(dir: string, name: string) {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter(p => path.basename(p).startsWith(name))
    .reduce((bytes, p) => bytes + fs.statSync(path.join(dir, p)).size, 0);
}

describe("P4 authorized retrieval replay", () => {
  it("bounds implicit recall without treating a late answer as an empty or current hit", async () => {
    vi.useFakeTimers();
    try {
      let late = false;
      const lookup = withinRecallBudget(async expired => {
        await new Promise(resolve => setTimeout(resolve, 80));
        late = expired();
        return "too late";
      });
      expect(AUTO_RECALL_MS).toBe(60);
      await vi.advanceTimersByTimeAsync(60);
      expect(await lookup).toBeUndefined();
      await vi.advanceTimersByTimeAsync(20);
      expect(late).toBe(true);
      expect(await withinRecallBudget(async () => "fresh")).toBe("fresh");
    } finally { vi.useRealTimers(); }
  });
  it("compares four paths using the same consent, query, dates and five source slots", async () => {
    const f = await createHubFixture(), { hub } = f, history = hub.memoryRuntime.builtinMemory.history;
    const a = project("a"), b = project("b");
    await hub.harness.commit(async tx => { Object.assign((await tx.doc(KuloProjectsDoc)).projects, { a, b }); }, BG);
    const topics = { personal: await hub.createTopic("日常"), archive: await hub.createTopic("归档旅行"),
      a: await hub.createTopic("甲", BG, "a"), b: await hub.createTopic("乙", BG, "b") };
    const cases = [...primary, ...extra];
    const keys = new Map<string, number>(), gold = new Map<string, Partition>();
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloStateDoc)).topics![topics.archive.id]!.archived = true;
      for (const [, , quote, p = "personal", when] of cases) {
        if (!quote) continue;
        const cid = topics[p].conversationId as ConversationId;
        const text = "纪要。" + (quote.includes("青山") ? "途中记录。".repeat(325) : "") + quote + "。";
        const at = day + (when === "early" ? -1 : 1) * (1000 + keys.size);
        const row = await tx.appendEntry(KuloUserEntry, cid, {
          data: { kuloContentVersion: 1, text, attachments: [], createdAt: at, projectScope: p === "a" || p === "b" ? projectScopeKey({ a, b }[p]) : null },
          model: [{ role: "user", content: text, timestamp: at }],
        });
        await tx.appendEntry(assistant, cid, { data: {}, model: [textTurn("收到")] });
        keys.set(quote, Number(row.id));
        gold.set(String(row.id), p);
      }
    }, BG);
    const elapsed = timers(), resources: Record<string, unknown> = {};
    const rss = () => +(process.memoryUsage().rss / 1024 / 1024).toFixed(1);
    const partitions = Object.keys(topics) as Partition[];
    const scope = (p: Partition) => p === "a" || p === "b" ? "project" as const : "conversation" as const;
    const group = (p: Partition) => p === "archive" ? "personal" : p;
    const newScope = (p: Partition): MemoryHistoryScope => group(p) === "personal" ? "personal" : "project";
    const t0 = performance.now();
    for (const p of partitions) await hub.history.search(topics[p].conversationId, { scope: scope(p), query: "预热" });
    resources.legacy = { init: +(performance.now() - t0).toFixed(2), rss: rss(), bytes: sizes(f.dir, "conversation-history.sqlite") };
    const t1 = performance.now();
    await history.drain();
    resources.incremental = { init: +(performance.now() - t1).toFixed(2), rss: rss(), bytes: sizes(f.dir, "authorized-history.sqlite") };
    const indexes = new Map<Partition, ReturnType<typeof vectors>>();
    const coords = new Map<string, Source>();
    const t2 = performance.now();
    for (const p of partitions.filter(x => x !== "archive")) {
      const cid = topics[p].conversationId;
      const approved: Source[] = [];
      let cursor: string | undefined;
      do {
        const page = await history.search(cid, { scope: newScope(p), query: "纪要", limit: 20, cursor });
        for (const { ref } of page.matches) {
          const src = await history.original({ ref });
          const id = String(src.messageId);
          expect(group(gold.get(id)!)).toBe(p);
          const source = { id, text: src.text, at: src.createdAt, ref, partition: p };
          approved.push(source);
          coords.set(id, source);
        }
        cursor = page.nextCursor;
      } while (cursor);
      indexes.set(p, vectors(approved));
    }
    expect(approvedIds(coords)).toEqual(approvedIds(gold));
    resources.vectors = { init: +(performance.now() - t2).toFixed(2), rss: rss(), disk: 0,
      encodedBytes: Buffer.byteLength(JSON.stringify([...indexes.values()].flatMap(v => v.rows.map(s => [...s.vector])))) };
    const stats = [primary, extra].map(() => Object.fromEntries(methods.map(m =>
      [m, { hit: 0, wrongFirst: 0, spurious: 0, misses: [] as string[] }])));
    for (const [i, [question, query, quote, p = "personal", when]] of cases.entries()) {
      const cid = topics[group(p)].conversationId;
      const args = { query, scope: scope(p), mode: "keywords" as const, limit: 5,
        after: when === "late" ? day : undefined, before: when === "early" ? day : undefined };
      const start = performance.now();
      // Legacy has no personal selector. Merge the two individually authorized topic searches.
      const old: { entryId: number; createdAt: number }[] = [];
      for (const topic of group(p) === "personal" ? [topics.personal, topics.archive] : [topics[p]]) {
        old.push(...(await hub.history.search(topic.conversationId, args)).matches);
      }
      old.sort((x, y) => y.createdAt - x.createdAt || y.entryId - x.entryId);
      elapsed.legacy.push(performance.now() - start);
      const now = performance.now();
      const current = await history.search(cid, { ...args, scope: newScope(p) });
      const ftTime = performance.now() - now;
      elapsed.incremental.push(ftTime);
      const ids: string[] = [];
      for (const match of current.matches) {
        const original = await history.original({ ref: match.ref });
        const read = await history.read(cid, { ref: match.ref });
        expect(read.text).toBe(original.text);
        if (original.messageId === keys.get(quote)) expect(read.text).toContain(quote);
        ids.push(String(original.messageId));
      }
      const tv = performance.now();
      const ranked = hybrid(indexes.get(group(p))!, query, ids, args.after, args.before);
      elapsed.hybrid.push(ftTime + performance.now() - tv);
      const terms = query.split(" ");
      const coverage = (text: string) => terms.filter(t => text.includes(t)).length;
      const sorted = [...ranked].sort((x, y) => coverage(y.content) - coverage(x.content) || y.createdAt - x.createdAt || y.score - x.score);
      elapsed.reranked.push(ftTime + performance.now() - tv);
      const candidates = { legacy: old.slice(0, 5).map(m => String(m.entryId)), incremental: ids,
        hybrid: ranked.slice(0, 5).map(r => r.id), reranked: sorted.slice(0, 5).map(r => r.id) };
      for (const m of methods) {
        const row = stats[Number(i >= primary.length)]![m]!, values = candidates[m];
        for (const id of values) {
          const source = coords.get(id)!;
          expect(source.partition).toBe(group(p));
          expect(source.at).toBeGreaterThanOrEqual(args.after ?? 0);
          expect(source.at).toBeLessThan(args.before ?? Infinity);
        }
        if (!quote) { if (values.length) row.spurious++; continue; }
        const expected = String(keys.get(quote));
        if (values.includes(expected)) row.hit++; else row.misses.push(question);
        if (values[0] !== expected) row.wrongFirst++;
      }
    }
    resources.finalRss = rss();
    if (process.env.KULO_REPLAY_METRICS === "1") console.info("RETRIEVAL", JSON.stringify({
      resources, timings: Object.fromEntries(methods.map(m => [m, timing(elapsed[m])])), stats,
    }));
    expect(stats[0]!.incremental!.hit).toBeGreaterThanOrEqual(27);
    expect(stats[0]!.incremental!.spurious + stats[1]!.incremental!.spurious).toBe(0);
    const personalScope: MemoryHistoryScope = "personal";
    const cross = await history.search(topics.personal.conversationId, { scope: personalScope, query: "读书会" });
    expect((await history.original({ ref: cross.matches[0]!.ref })).archived).toBe(true);
    expect((await history.search(topics.personal.conversationId, { scope: personalScope, query: "发布窗口" })).matches).toEqual([]);
  });
});

function approvedIds(map: Map<string, unknown>) { return [...map.keys()].sort(); }
