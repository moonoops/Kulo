import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
  AssistantEntry, Harness, ToolResultEntry, createRegistry,
  type ConversationId, type EntryRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY as CAP_MEM,
  EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY as CAP_DISP,
  type HindsightMemoryConfig, type TicketRecord,
} from "@kulo/protocol";
import { isProtectedAcpPath } from "../packages/env/src/external-agent-drivers.js";
import { collectAllConversationIds } from "../packages/hub/src/builtin-memory-doc.js";
import { MemoryContextEntry } from "../packages/hub/src/builtin-memory-entries.js";
import { isChitchatRecallQuery, rankAndFoldAuthorizedCandidates } from "../packages/hub/src/builtin-memory-query.js";
import { BuiltinMemoryDoc, BuiltinMemoryService } from "../packages/hub/src/builtin-memory-service.js";
import { BuiltinMemoryStore, BuiltinMemoryStoreError } from "../packages/hub/src/builtin-memory-store.js";
import {
  BUILTIN_MEMORY_FAILOVER_PAUSE_FILE as PAUSE_FILE,
  CLUSTER_BUILTIN_MEMORY_CAPABILITY as SYNC_CAP,
  verifyReplicaBuiltinMemoryMeta, verifyStagedManifestBuiltinMemory,
} from "../packages/hub/src/cluster-sync-paths.js";
import { ClusterSyncService, readReplicaState } from "../packages/hub/src/cluster-sync.js";
import { historyEntryText } from "../packages/hub/src/conversation-history.js";
import { BUILTIN_MEMORY_REDACTION_PENDING_FILE as REDACT_FILE, scrubBuiltinMemorySecrets } from "../packages/hub/src/credential-redaction.js";
import { handleBuiltinMemoryRoutes } from "../packages/hub/src/http/builtin-memory-routes.js";
import type { HubHttpRouteContext } from "../packages/hub/src/http/context.js";
import { extractDisplayMessages, extractLiveState, summarizeEntryForInspect } from "../packages/hub/src/hub-display-projection.js";
import { extractEntryTextAndRole, isCursorAhead } from "../packages/hub/src/memory-flush-extract.js";
import { executeMemoryForget } from "../packages/hub/src/memory-forget.js";
import { buildExternalAgentRunRequest } from "../packages/hub/src/prompts/external-agent.js";
import { RecentWorkUpdateEntry } from "../packages/hub/src/recent-work.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { voiceHistory } from "../packages/hub/src/voice-context.js";
import { KuloWorkingMemoryDoc, commitWorkingMemory } from "../packages/hub/src/working-memory.js";
import { createHubFixture, createScriptedModels, textTurn } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const BG = BACKGROUND_CONTEXT;
const ROUTER = { role: "router" as const, conversationId: "1" };
let seq = 0;
type RetainIn = Parameters<BuiltinMemoryStore["retain"]>[0];
type RecallIn = Parameters<BuiltinMemoryStore["recall"]>[1];

const noHs = (): HindsightMemoryConfig => ({
  enabled: false, endpoint: "http://127.0.0.1:8888", endpoints: [], caCertPem: "",
  routerApiKeyEnv: "", workerApiKeyEnv: "", authFile: "",
  autoAttachTopLevelRouters: false, banks: { private: "kulo-core", shared: "kulo-shared" },
});
const openStore = (p = "kulo-mem-") => {
  const dir = useTempDir(p);
  const store = new BuiltinMemoryStore({ stateDir: dir });
  registerCleanup(() => store.close());
  return { dir, store };
};
const retain = (s: BuiltinMemoryStore, content: string, o: Partial<RetainIn> = {}) =>
  s.retain({
    callerRole: "router", bank: "private", scopeKind: "global", source: "tool",
    sourceId: `s-${++seq}`, evidenceLevel: "user_decision", category: "fact", content, ...o,
  });
const recall = (s: BuiltinMemoryStore, q: string, o: Partial<RecallIn> = {}) =>
  s.recall(q, { callerRole: "router", bank: "private", ...o });
const tRet = (s: BuiltinMemoryService, content: string, callId: string) =>
  s.retainFromTool({ caller: ROUTER, bank: "private", content, callId }, BG);
const tRec = (s: BuiltinMemoryService, query: string) =>
  s.recallForTool({ caller: ROUTER, bank: "private", query }, BG);
const clr = (s: BuiltinMemoryService, expectedEpoch: number, operationId: string) =>
  s.clearAll({ confirm: true, expectedEpoch, operationId }, BG);
const okActive = (s: BuiltinMemoryService, on: boolean) =>
  expect([s.isBlocked, s.isEffectiveActive()]).toEqual([!on, on]);

async function openSvc(dir = useTempDir("kulo-bm-"), start = true) {
  const reqs: TranscriptContext[] = [];
  const sc = createScriptedModels({
    modelId: "m",
    respond: (ctx) => {
      reqs.push(JSON.parse(JSON.stringify(ctx)) as TranscriptContext);
      return textTurn("ok");
    },
  });
  const raw = noHs();
  const eff = noHs();
  let h!: Harness;
  const svc = new BuiltinMemoryService({
    stateDir: dir, getHarness: () => h,
    getEffectiveMemoryConfig: () => eff, getRawMemoryConfig: () => raw, redact: (t) => t,
  });
  const ext = svc.createRecallExtension();
  const reg = createRegistry();
  reg.install(ext);
  const db = await openNodeSqliteStorage(path.join(dir, "kulo.sqlite"));
  h = await Harness.open(db, { models: sc.models, registry: reg }, BG);
  const agent = { model: { provider: "openai", modelId: "m" }, extensions: [ext], thinkingLevel: "off" as const };
  const root = await h.root(BG, { agent });
  await h.commit(async (tx) => ensureDefaultRootTopic(await tx.doc(KuloStateDoc)), BG);
  const close = async () => {
    await svc.close();
    await h.close(BG);
  };
  registerCleanup(close);
  if (start) await svc.start(BG);
  return { dir, h, root, reqs, svc, raw, eff, close };
}

const mkRes = (id: number, text: string): EntryRecord => ({
  id: id as never, kind: ToolResultEntry.kind, data: {},
  model: [{
    role: "toolResult", toolCallId: "tc1", toolName: "kulo_memory_recall",
    isError: false, content: [{ type: "text", text }], timestamp: 2001,
  }],
}) as unknown as EntryRecord;

describe("BuiltinMemoryStore & query engine", () => {
  it("enforces isolation, dedup, move, scopeFilter, flush supersede/resolve & scrub lock", async () => {
    const { dir, store } = openStore();
    let writes = 0;
    store.setOnWrite(() => {
      writes += 1;
    });
    const invalid: Array<Partial<RetainIn>> = [
      { callerRole: "worker", bank: "private", evidenceLevel: "ticket_outcome" },
      { callerRole: "router", bank: "shared", scopeKind: "project", projectId: "pa" },
      { callerRole: "worker", bank: "shared", scopeKind: "project", evidenceLevel: "ticket_outcome" },
    ];
    for (const bad of invalid) {
      await expect(retain(store, "bad", bad)).rejects.toBeInstanceOf(BuiltinMemoryStoreError);
    }

    const txt = "Gateway port 8787 on /etc/nginx/conf.d/app.conf";
    const pA = await retain(store, txt, { scopeKind: "project", projectId: "pa", topicId: "ta", category: "decision" });
    const pB = await retain(store, txt, { scopeKind: "project", projectId: "pb", topicId: "tb", category: "decision" });
    expect(pA.id).not.toBe(pB.id);
    const bOpt = { projectId: "pb", topicId: "tb" };
    expect((await recall(store, "/etc/nginx/conf.d/app.conf", bOpt)).map((x) => x.id)).toEqual([pB.id]);
    expect((await store.purgeScope({ topicId: "ta" })).removedIds).toContain(pA.id);
    expect((await recall(store, "port 8787", bOpt)).map((x) => x.id)).toEqual([pB.id]);

    await store.reassignTopicProject("tb", null);
    expect(await recall(store, "port 8787", { topicId: "tb" })).toHaveLength(1);
    expect(await recall(store, "port 8787", { projectId: "pb", topicId: "to" })).toHaveLength(0);
    expect(Array.isArray(await recall(store, "C++ ??? 🚀", { topicId: "tb" }))).toBe(true);

    const f1 = await retain(store, "默认 pnpm 构建", { category: "decision" });
    const f2 = await retain(store, "默认 corepack pnpm 构建", { category: "decision", supersedesId: f1.id });
    expect((await recall(store, "pnpm 构建")).map((x) => x.id)).toEqual([f2.id]);

    const al = (c: string, o: Partial<RetainIn> = {}) =>
      retain(store, c, { scopeKind: "project", projectId: "p1", category: "decision", ...o });
    await al("Legacy port 4001", { topicId: "t1", source: "flush", sourceId: "flush:flush:1:10:abcdef1234:fp1" });
    await al("Topic ALPHA_TOPIC_42", { scopeKind: "topic", topicId: "t2", category: "fact" });
    await al("Global ZEBRA_99", { scopeKind: "global", topicId: "t2", source: "flush", category: "fact" });
    const pOpt = { scopeFilter: "project" as const, projectId: "p1" };
    expect((await recall(store, "ALPHA_TOPIC_42", pOpt)).some((x) => x.content.includes("ALPHA_TOPIC_42"))).toBe(true);
    expect(await recall(store, "ZEBRA_99", pOpt)).toHaveLength(0);

    await al("Port 4002", { source: "flush", sourceId: "flush:flush:1:12:fedcba4321:fp2", supersedesId: "flush:1:10:abcdef1234" });
    const r4001 = await recall(store, "4001", { projectId: "p1" });
    const r4002 = await recall(store, "4002", { projectId: "p1" });
    expect([r4001.length, r4002.length]).toEqual([0, 1]);

    const w0 = writes;
    const res = await al("Resolved", {
      source: "flush", status: "resolved",
      sourceId: "flush:flush:1:15:9999999999:fp3", supersedesId: "flush:1:12:fedcba4321",
    });
    expect([res.inserted, writes > w0]).toEqual([false, true]);
    expect(await recall(store, "4002", { projectId: "p1" })).toHaveLength(0);

    const bak = path.join(useTempDir("kulo-bak-"), "m.sqlite");
    const [sc, mt, bk] = await Promise.all([
      store.runExclusiveUnopened(() => scrubBuiltinMemorySecrets(dir, (s) => s)),
      store.getMetaSnapshot(),
      store.backupTo(bak),
    ]);
    expect([sc.deletedRows, mt.appliedClearEpoch, bk]).toEqual([0, 0, true]);
  });

  it("filters chitchat, guarantees exact/BM25 #1, pre-filters 620 rows & fences epochs", async () => {
    const cc: Array<[string, boolean]> = [
      ["端口多少", false], ["端口?", false], ["好的", true], ["ok", true], ["   ...  ", true],
    ];
    expect(cc.map(([q]) => isChitchatRecallQuery(q))).toEqual(cc.map(([, v]) => v));

    const now = Date.now();
    const row = (id: string, content: string, embedding_model: string | null) => ({
      id, bank: "private" as const, scope_kind: "global" as const, project_id: null, topic_id: null,
      content, content_hash: `h-${id}`, category: "fact" as const, evidence_level: "user_decision" as const,
      durability: "permanent" as const, importance: 0.7, created_at: now, updated_at: now, embedding_model,
    });
    const rows = [
      ...Array.from({ length: 5 }, (_, i) => row(`v-${i}`, `Note ${i}`, "e5")),
      row("exact-1", "Port 8787 /etc/kulo.conf", null),
    ];
    const ranked = rankAndFoldAuthorizedCandidates({
      rows, ftsRankMap: new Map([["exact-1", 1]]),
      vecRankMap: new Map(rows.slice(0, 5).map((r, i) => [r.id, i + 1])),
      exactHitIds: new Set(["exact-1"]), effectiveProjectById: new Map(),
      callerRole: "router", bank: "private", limit: 4, now,
    });
    expect([ranked.length, ranked.some((h) => h.id === "exact-1")]).toEqual([4, true]);

    const { store } = openStore("kulo-pf-");
    const tag = "ERR_OLD_PERMANENT_9981";
    await retain(store, `Anchor ${tag}`, {
      scopeKind: "project", projectId: "pt", category: "decision", durability: "permanent", now: 1_000,
    });
    for (let i = 0; i < 620; i += 1) {
      await retain(store, `Noise anchor ${i}`, { scopeKind: "project", projectId: "po", now: 2_000 + i });
    }
    const fts = await recall(store, "anchor", { projectId: "pt", limit: 6 });
    expect([fts.some((h) => h.content.includes(tag)), fts.every((h) => !h.content.includes("Noise"))]).toEqual([true, true]);
    const ex = await recall(store, tag, { projectId: "pt", limit: 6 });
    expect(ex.some((h) => h.content.includes(tag))).toBe(true);

    await store.clearAll(2);
    await expect(retain(store, "Stale", { expectedAppliedClearEpoch: 1 }))
      .rejects.toMatchObject({ code: "EPOCH_MISMATCH" });
  });
});

describe("BuiltinMemoryService lifecycle, revocation, failover & prompt cache", () => {
  it("starts fail-closed, clears L2 keeping L1, enforces idempotency/409 & recovers crash/pause", async () => {
    const f = await openSvc(undefined, false);
    okActive(f.svc, false);
    await f.svc.start(BG);
    okActive(f.svc, true);

    await commitWorkingMemory(f.h, (t) => t, (doc) => {
      doc.buckets.global = [{
        id: "l1", bucketId: "global", category: "commitment", evidenceLevel: "user_decision",
        status: "active", date: "2026-11-23", summary: "Keep L1", fingerprint: "fp1",
        provenance: { conversationId: 1, entryId: 1, sourceRole: "user" }, createdAt: 1, updatedAt: 1,
      }];
    }, BG);
    await tRet(f.svc, "Port 9123", "c1");
    expect(await tRec(f.svc, "9123")).toHaveLength(1);
    await expect(clr(f.svc, 99, "op-stale")).rejects.toMatchObject({ status: 409 });

    expect(await clr(f.svc, 0, "op-1")).toMatchObject({ clearTargetEpoch: 1, appliedClearEpoch: 1 });
    expect((await f.h.snapshot(KuloWorkingMemoryDoc, BG))?.buckets.global?.[0]?.summary).toContain("Keep L1");
    expect(await tRec(f.svc, "9123")).toHaveLength(0);

    await tRet(f.svc, "Post-clear 9456", "c2");
    expect((await clr(f.svc, 0, "op-1")).clearTargetEpoch).toBe(1);
    expect(await tRec(f.svc, "9456")).toHaveLength(1);

    await f.h.commit(async (tx) => {
      (await tx.doc(BuiltinMemoryDoc)).clearTargetEpoch = 2;
    }, BG);
    await f.close();

    const re = await openSvc(f.dir);
    const v = await re.svc.getStateView(BG);
    expect([v.clearTargetEpoch, v.appliedClearEpoch, v.blocked]).toEqual([2, 2, undefined]);
    expect(await tRec(re.svc, "9456")).toHaveLength(0);

    const pf = path.join(f.dir, PAUSE_FILE);
    fs.writeFileSync(pf, "behind\n");
    re.svc.setFailoverPaused(true);
    okActive(re.svc, false);
    expect((await clr(re.svc, 2, "op-rec")).blocked).toBeUndefined();
    okActive(re.svc, true);
    expect(fs.existsSync(pf)).toBe(false);
  });

  it("revokes recalled context, purges outbox & redacts memory tools across all surfaces", async () => {
    const f = await openSvc();
    const saved = await tRet(f.svc, "Codename Aurora-42", "cr1");
    const conv = (await f.h.conversation(1 as ConversationId, BG))!;
    const uMsg = { role: "user" as const, content: "查代号", timestamp: 1000 };
    const sMsg = { role: "user" as const, content: "[KULO_RECENT_WORK_UPDATE]\nTask", timestamp: 1001 };
    const mMsg = { role: "user" as const, content: "[KULO_MEMORY_CONTEXT builtin-router:1:2]\n- Aurora-42", timestamp: 1002 };

    let tid = 0;
    await f.h.commit(async (tx) => {
      const app = await tx.appendEntry(KuloUserEntry, 1 as ConversationId, {
        data: { kuloContentVersion: 1, text: "查代号", attachments: [] } as never, model: [uMsg],
      });
      const eid = typeof app === "object" && app && "id" in app ? (app as { id: number }).id : Number(app);
      tid = Number(eid);
      await tx.appendEntry(RecentWorkUpdateEntry, 1 as ConversationId, {
        data: { kind: "recent_work", hash: "a" } as never,
        edits: [{ target: eid as never, action: "replace", messages: [sMsg, uMsg] }],
      });
      await tx.appendEntry(MemoryContextEntry, 1 as ConversationId, {
        data: {
          sourceId: "builtin-router:1:2", text: mMsg.content, engine: "builtin",
          clearEpoch: 0, memoryIds: [saved.id], targetEntryId: tid,
        } as never,
        edits: [{ target: eid as never, action: "replace", messages: [sMsg, mMsg, uMsg] }],
      });
      const doc = await tx.doc(BuiltinMemoryDoc);
      doc.pendingDeliveries["flush:fm"] = {
        sourceId: "flush:fm", bank: "private", scopeKind: "global", source: "flush",
        evidenceLevel: "user_decision", category: "fact", content: "Secret sc-77",
        clearEpoch: doc.clearTargetEpoch, engineEpoch: doc.engineEpoch, createdAt: 1,
      };
    }, BG);

    const before = await conv.context(BG);
    expect(voiceHistory(before, (t) => t)).toEqual([{ role: "user", text: "查代号" }]);
    expect(JSON.stringify(before.contributions)).toContain("Aurora-42");

    expect((await f.svc.forgetPrivateTerm("Aurora-42", BG)).removedRecords).toBe(1);
    const after = await conv.context(BG);
    const rest = after.contributions[after.entries.findIndex((e) => Number(e.id) === tid)]!;
    expect(rest.map((m) => m.content)).toEqual([sMsg.content, uMsg.content]);

    await f.svc.forgetPrivateTerm("sc-77", BG);
    await f.svc.drainOutbox(BG);
    expect(await recall(f.svc.store, "sc-77")).toHaveLength(0);

    const resE = mkRes(901, "TOP_SECRET Aurora-42");
    const callE = {
      id: 900 as never, kind: AssistantEntry.kind, data: {},
      model: [{
        role: "assistant", stopReason: "toolUse", timestamp: 2000,
        content: [{ type: "toolCall", id: "tc1", name: "kulo_memory_recall", arguments: { query: "Aurora-42" } }],
      }],
    } as unknown as EntryRecord;
    const disp = extractDisplayMessages([...after.entries, callE, resE], { includeToolResults: true });
    const tc = disp.find((x) => x.toolCalls?.length)?.toolCalls?.[0];
    expect(tc).toMatchObject({ name: "kulo_memory_recall", argsSummary: "", result: { text: "ok" } });
    expect([tc?.actionSummary, JSON.stringify(disp).includes("TOP_SECRET")]).toEqual([undefined, false]);
    expect(historyEntryText(resE)).toBeUndefined();
    expect(extractEntryTextAndRole(resE, (t) => t)).toBeUndefined();
    expect(summarizeEntryForInspect(resE).summary).toBe("kulo_memory_recall: ok");
    const live = extractLiveState({
      entries: [],
      docs: { "pi.live": { run: { id: 1 }, tools: [{ callId: "c1", name: "kulo_memory_recall", status: "running", output: "RAW" }] } },
    } as never);
    expect([live.activeTools[0]?.name, live.activeTools[0]?.outputTail]).toEqual(["kulo_memory_recall", undefined]);
  });

  it("keeps prompt cache monotonic, locks shared bank on failover & enforces cursor order", async () => {
    const f = await openSvc();
    await tRet(f.svc, "端口 8787 /etc/nginx/conf.d/app.conf", "cc1");
    const turn = async (content: string) => {
      await f.root.submit({ type: "input", content }, BG);
      await f.root.waitForIdle(BG);
    };
    await turn("端口多少");
    const t1 = f.reqs[0]!.messages;
    const hasCtx = t1.some((m) =>
      typeof m.content === "string" && m.content.includes("8787") && m.content.includes("[KULO_MEMORY_CONTEXT"),
    );
    expect(hasCtx).toBe(true);
    await turn("好的");
    expect(f.reqs[1]!.messages.slice(0, t1.length)).toEqual(t1);
    await clr(f.svc, 0, "op-c");
    await turn("继续说说");
    expect(JSON.stringify(f.reqs[2]!.messages)).not.toContain("8787");

    f.raw.enabled = true;
    f.raw.accessMode = "private-only";
    f.eff.enabled = false;
    const flags = [f.svc.isEffectiveActive(), f.svc.isSharedEffectiveActive(), f.svc.getExternalMemoryMode()];
    expect(flags).toEqual([true, false, "none"]);
    const cs: Array<[number, number, number, number, boolean]> = [
      [10, 1000, 10, 500, true], [10, 0, 10, 1000, true], [11, 500, 10, 0, true],
      [10, 500, 10, 0, false], [9, 500, 10, 0, false],
    ];
    expect(cs.map(([a, b, c, d]) => isCursorAhead(a, b, c, d))).toEqual(cs.map(([, , , , e]) => e));
  });
});

describe("ACP compatibility, forget/scrub, HTTP guards & cluster failover", () => {
  it("gates ACP memoryMode, protects paths, tracks soft-deleted convs & scrubs secrets", async () => {
    const ticket = {
      id: "t1", title: "F", goal: "F", scope: "s/", projectId: "p1", envId: "e", workspaceDir: "/tmp/r",
      role: "developer", status: "running", runEpoch: 1, workerConversationId: 10, originConversationId: 1,
      externalExecution: { binding: { kind: "codex", envId: "e" }, workspaceMode: "staged" },
    } as unknown as TicketRecord;
    const base = {
      ticket, runEpoch: 1, isResumingNativeSession: false, materialized: [],
      hasConnections: false, memoryEnabled: true, memoryMode: "builtin" as const,
    };
    const oldR = buildExternalAgentRunRequest({ ...base, runId: "r1", envCapabilities: [CAP_DISP] });
    expect(["memoryMode" in oldR, oldR.memoryEnabled]).toEqual([false, undefined]);
    const newR = buildExternalAgentRunRequest({ ...base, runId: "r2", envCapabilities: [CAP_DISP, CAP_MEM] });
    expect(newR).toMatchObject({ memoryEnabled: true, memoryMode: "builtin" });
    for (const s of ["kulo_memory_recall", "kulo_memory_ingest"]) expect(newR.developerInstructions).toContain(s);
    for (const s of ["kulo_memory_search_pages", "kulo_memory_reflect"]) expect(newR.developerInstructions).not.toContain(s);

    const files = ["memory.sqlite", "memory.sqlite-wal", "memory.sqlite.failover-paused", "memory.sqlite.redaction-pending"];
    for (const p of files) expect(isProtectedAcpPath(`/state/${p}`, false)).toBe(true);
    const cIds = collectAllConversationIds({
      topics: { a: { id: "a", conversationId: 11 } as never, d: { id: "d", conversationId: 22, deletedAt: 1 } as never },
      tickets: {},
    } as never);
    expect(cIds).toEqual(expect.arrayContaining([1, 11, 22]));

    const { dir, store } = openStore("kulo-sc-");
    await retain(store, "Birthday May 19");
    await retain(store, "Release May 19", {
      callerRole: "worker", bank: "shared", scopeKind: "project", projectId: "p1",
      source: "worklog", evidenceLevel: "ticket_outcome", category: "worklog",
    });
    const out = await executeMemoryForget({
      term: "May 19", caller: ROUTER,
      host: {
        addForgottenTerm: async (t) => ({ added: true, entry: { term: t, normalized: t.toLowerCase(), addedAt: 1 }, total: 1 }),
        forgetFromRelationship: async () => ({ removedLines: 0 }),
        forgetFromBuiltinMemory: async (t) => ({ removedRecords: (await store.forgetPrivateTerm(t)).removedRecords }),
        getMemoryConfig: noHs,
      },
    });
    const sh = await recall(store, "May 19", { callerRole: "worker", bank: "shared", projectId: "p1" });
    expect([out.builtinMemoryRemovedRecords, (await recall(store, "May 19")).length, sh.length]).toEqual([1, 0, 1]);

    await retain(store, "Key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890 stored");
    await retain(store, "Benign SQLite WAL decision");
    await store.close();
    const dbp = path.join(dir, "memory.sqlite");
    const leakKey = "sk-live-1234567890abcdef1234567890";
    const cols = [
      "id,bank,scope_kind,project_id,topic_id,source,source_id,evidence_level,category,content,content_hash",
      "identifiers_text,tokens_text,status,durability,created_at,updated_at,last_accessed_at,access_count",
    ].join(",");
    const db = new DatabaseSync(dbp);
    db.prepare(
      `INSERT INTO memories (${cols}) VALUES (`
      + `'leak-1','private','global',NULL,NULL,'tool','sl1','user_decision','fact','${leakKey}','h','k','k','active','permanent',1,1,1,0)`,
    ).run();
    db.close();

    const pend = path.join(dir, REDACT_FILE);
    const sc = await scrubBuiltinMemorySecrets(dir, (t) => t, { isKnownSecret: (t) => t.includes(leakKey) });
    expect([sc.deletedRows, fs.existsSync(pend)]).toEqual([2, false]);
    const vdb = new DatabaseSync(dbp, { readOnly: true });
    const leak = (vdb.prepare("SELECT COUNT(*) AS c FROM memories WHERE id='leak-1'").get() as { c: number }).c;
    const fts = vdb.prepare("SELECT tokens_text FROM memories_fts").all() as Array<{ tokens_text: string }>;
    vdb.close();
    expect([leak, fts.every((r) => !r.tokens_text.includes("sk")), fts.some((r) => r.tokens_text.includes("sqlite"))]).toEqual([0, true, true]);
    fs.writeFileSync(pend, "1\n");
    expect([(await scrubBuiltinMemorySecrets(dir, (s) => s)).deletedRows, fs.existsSync(pend)]).toEqual([0, false]);
  });

  it("enforces HTTP 400/401/403/409/503 guards and cluster replica clear-epoch verification", async () => {
    const f = await createHubFixture({ http: true, prefix: "kulo-mh-" });
    const api = f.api!;
    const origin = f.server!.url;
    const hdr = { headers: { Origin: origin } };
    type View = { enabled: boolean; revision: number; clearTargetEpoch: number };

    expect((await api.get("/api/builtin-memory", { token: null })).status).toBe(401);
    const g = await api.get<View>("/api/builtin-memory");
    expect([g.status, g.headers.get("cache-control"), g.data.enabled]).toEqual([200, "no-store", true]);
    const rev = g.data.revision;
    const enPath = "/api/builtin-memory/enabled";
    const clPath = "/api/builtin-memory/clear";
    expect((await api.post(enPath, { enabled: false, expectedRevision: rev }, { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await api.post(enPath, { enabled: false, expectedRevision: rev + 5 }, hdr)).status).toBe(409);
    const tog = await api.post<View>(enPath, { enabled: false, expectedRevision: rev }, hdr);
    expect(tog.data).toMatchObject({ enabled: false, revision: rev + 1 });

    let sshSt = 0;
    const ssh = (method: string, pathname: string) => handleBuiltinMemoryRoutes({
      hub: f.hub, req: { method, headers: { origin } }, res: { setHeader: () => {} },
      parsedUrl: new URL(`${origin}${pathname}`), pathname,
      authority: { hasOwnerHubControl: true, isSshPrincipal: true },
      readJsonObject: async () => ({ confirm: true, expectedEpoch: 0, operationId: "op-s" }),
      readJsonBody: async () => ({}),
      sendJson: (_r: http.ServerResponse, s: number) => {
        sshSt = s;
      },
      requestOrigin: () => origin, currentDevice: () => "local", hasLocalDeviceControl: () => false,
      hasOwnerHubControl: () => true, isHubSecret: () => false, openNativePermissionSettings: async () => {},
      conversationQueryContext: async (_a: unknown, _b: unknown, run: (c: typeof BG) => Promise<unknown>) => run(BG),
    } as unknown as HubHttpRouteContext);
    await ssh("POST", clPath);
    expect(sshSt).toBe(403);
    sshSt = 0;
    await ssh("GET", "/api/builtin-memory");
    expect(sshSt).toBe(403);

    f.hub.beginHandoverBarrier();
    const bBody = { confirm: true, expectedEpoch: tog.data.clearTargetEpoch, operationId: "op-5" };
    expect((await api.post(clPath, bBody, hdr)).status).toBe(503);
    f.hub.releaseHandoverBarrier();
    expect((await api.post(clPath, { confirm: true, expectedEpoch: null, operationId: "op-n" }, hdr)).status).toBe(400);

    const sync = new ClusterSyncService({
      stateDir: f.stateDir, getHubId: () => "hub", getPrimaryNodeId: () => "n1", getClusterEpoch: () => 1,
      hasRemoteStandbys: () => true, getEffectiveIdentityDir: () => f.identityDir,
      backupSqliteDb: (n, d) => f.hub.backupSyncSqlite(n, d),
      getBuiltinMemoryMeta: () => f.hub.memoryRuntime.builtinMemory.getClusterMeta(),
      readVaultEntries: async () => [],
      getSenderKeys: () => {
        throw new Error("unused");
      },
      resolveStandbyPublicKey: () => undefined, notifySyncAvailable: () => {},
    });
    await retain(f.hub.memoryRuntime.builtinMemory.store, "Sync item");
    const man = await sync.flushNow();
    expect(man.sqlite.some((s) => s.name === "memory.sqlite")).toBe(true);
    expect(man.requiredCapabilities).toContain(SYNC_CAP);
    expect(man.requiredDbs).toContain("memory.sqlite");
    expect(man.builtinMemoryMeta?.clearTargetEpoch).toBe(0);
    await sync.close();

    const rep = useTempDir("kulo-rep-");
    await f.hub.memoryRuntime.builtinMemory.store.backupTo(path.join(rep, "memory.sqlite"));
    const ok0 = verifyReplicaBuiltinMemoryMeta(rep, { clearTargetEpoch: 0, appliedClearEpoch: 0 }).ok;
    const bad3 = verifyReplicaBuiltinMemoryMeta(rep, { clearTargetEpoch: 3, appliedClearEpoch: 3 }).ok;
    expect([ok0, bad3, PAUSE_FILE]).toEqual([true, false, "memory.sqlite.failover-paused"]);
    const meta = { clearTargetEpoch: 0, appliedClearEpoch: 0, lastAppliedSeq: 0 };
    const rState = {
      version: 1, hubId: "h", primaryNodeId: "n", epoch: 1, generation: 4,
      vaultRevision: 1, syncedAt: 1, pendingVaultEnvelope: false, uploadsComplete: true, builtinMemoryMeta: meta,
    };
    fs.writeFileSync(path.join(rep, "replica-state.json"), JSON.stringify(rState));
    expect(readReplicaState(rep)?.builtinMemoryMeta).toEqual(meta);
    expect(() => verifyStagedManifestBuiltinMemory(rep, { requiredCapabilities: ["unknown-v9"] })).toThrow(/不支持同步能力/);
    const badMan = { requiredCapabilities: [SYNC_CAP], builtinMemoryMeta: { clearTargetEpoch: 5, appliedClearEpoch: 5 } };
    const okMan = { requiredCapabilities: [SYNC_CAP], builtinMemoryMeta: { clearTargetEpoch: 0, appliedClearEpoch: 0 } };
    expect(() => verifyStagedManifestBuiltinMemory(rep, badMan)).toThrow(/校验失败/);
    expect(() => verifyStagedManifestBuiltinMemory(rep, okMan)).not.toThrow();
  });
});
