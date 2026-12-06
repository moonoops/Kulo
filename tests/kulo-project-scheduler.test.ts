import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { type TranscriptContext } from "@earendil-works/pi-ai";
import { AgentDoc, Harness, MemoryStorage, createRegistry, defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import type { EnvManager } from "@kulo/env";
import type { SubagentRecord, TicketRecord, TopicSummary } from "@kulo/protocol";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import {
  computeSlotSummary, hasActiveSubagents, isTicketUnfinished, listSortedTopics,
  releaseProjectWrite, releaseSlot, ticketsShareWriteScope, toTicketCardView, tryClaimSlot, type KuloDurableState,
} from "../packages/hub/src/state.js";
import { createWorkerExtension } from "../packages/hub/src/tools-worker.js";
import type { KuloUploadStore } from "../packages/hub/src/uploads.js";
import {
  allUserText, createHubFixture, createScriptedModels, reportTurn, sendAndWait, textTurn,
  toolResultText, toolResults, toolTurn, type ScriptedHandler,
} from "./helpers/hub-harness.js";
import { createGate, registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const model = { provider: "openai", modelId: "gpt-4o" };
const uploads = { buildMultimodalContent: (content: string) => ({ content }) } as unknown as KuloUploadStore;
const SLOTS1 = { holders: ["T1"], writeHolders: ["T1"] };
const ST_API = "/api/scheduled-tasks";
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);

afterEach(() => vi.restoreAllMocks());

const tkt = (id: string, workspaceDir = `/p/${id}`, extra: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `c:${id}`, title: id, goal: id, scope: workspaceDir, role: "coder", status: "queued",
  envId: "local", workspaceDir, workerConversationId: 2, runEpoch: 1, createdAt: Number(id.replace(/\D/g, "")) || 1, updatedAt: 1, ...extra,
});
const mkState = (...tickets: TicketRecord[]): KuloDurableState => ({
  nextTicketNumber: 1, tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
  commandIndex: {}, conversationToTicket: {}, subagents: {}, topics: {}, slots: { holders: [] },
});
const mkEnv = (online: Record<string, boolean>, beforeCreate?: () => Promise<void>): EnvManager => ({
  getEnvDescriptor: (id: string) => ({ id, online: Boolean(online[id]) }),
  createWorkerExecutionEnv: () => ({
    createDir: async () => (await beforeCreate?.(), { ok: true, value: undefined }),
  }),
}) as unknown as EnvManager;

async function runSched(opts: {
  online?: Record<string, boolean>; beforeCreate?: () => Promise<void>; uploads?: KuloUploadStore; maxWorkers?: number;
  onTicketSettled?: (id: string) => void; resumeWaitingTicket?: (id: string, c: typeof ctx) => Promise<void>;
  respond?: Parameters<typeof createScriptedModels>[0]["respond"]; sqliteFile?: string;
  extraExts?: ReturnType<typeof defineExtension>[]; workerExts?: ReturnType<typeof defineExtension>[];
  noWorker?: boolean; workerCount?: number;
  seed: (s: KuloDurableState, rId: number, wIds: number[]) => Array<{ t: TicketRecord; input?: Record<string, unknown> }>;
}) {
  const workerTask = createWorkerTicketTask({
    envManager: mkEnv(opts.online ?? { local: true }, opts.beforeCreate),
    uploads: opts.uploads ?? uploads, getMaxConcurrentWorkers: () => opts.maxWorkers ?? 1,
    ...(opts.onTicketSettled ? { onTicketSettled: opts.onTicketSettled } : {}),
    ...(opts.resumeWaitingTicket ? { resumeWaitingTicket: opts.resumeWaitingTicket } : {}),
  });
  const reg = createRegistry();
  for (const ext of opts.extraExts ?? []) reg.install(ext);
  reg.install(defineExtension({ name: "test-sched", tasks: [workerTask] }));
  const models = createScriptedModels({ modelId: "gpt-4o", ...(opts.respond ? { respond: opts.respond } : { fallback: textTurn("done") }) }).models;
  const openH = async () => Harness.open(opts.sqliteFile ? await openNodeSqliteStorage(opts.sqliteFile) : new MemoryStorage(), { models, registry: reg }, ctx);
  let h = await openH();
  registerCleanup(() => h.close(ctx));
  const root = await h.root(ctx, { agent: { model, ...(opts.workerExts ? { extensions: [] } : {}) } });
  const workers = opts.noWorker ? [] : await Promise.all(Array.from({ length: opts.workerCount ?? 1 }, () =>
    h.createConversation({ ownership: { kind: "ownerless" }, agent: { model, ...(opts.workerExts ? { extensions: opts.workerExts } : {}) } }, ctx),
  ));
  const tids: number[] = [];
  await root.commit(async (tx) => {
    const s = await tx.doc(KuloStateDoc);
    for (const itm of opts.seed(s, Number(root.id), workers.map((w) => Number(w.id)))) {
      const tid = Number(await tx.createTask(workerTask, { ticketId: itm.t.id, runEpoch: 1, promptOverride: null, ...itm.input }, { ownership: { kind: "conversation" }, background: true }));
      itm.t.activeTaskId = tid;
      s.tickets[itm.t.id] = itm.t;
      tids.push(tid);
    }
  }, ctx);
  h.resume();
  const waitDone = (idx = 0) => waitFor(async () => (await h.commit((tx) => tx.task(tids[idx] as never), ctx))?.state.status === "terminal");
  const snap = async () => (await h.snapshot(KuloStateDoc, ctx))!;
  const reopen = async () => {
    await h.close(ctx);
    h = await openH();
    h.resume();
    return h;
  };
  return { get h() { return h; }, root, workers, tids, waitDone, snap, reopen };
}

async function openSchedHub(worker: ScriptedHandler = () => reportTurn("完成"), orchestrator: ScriptedHandler = "收到", http = false) {
  const requests: TranscriptContext[] = [];
  const wrapped: ScriptedHandler = async (req, call) => {
    requests.push(req);
    return typeof worker === "function" ? worker(req, call) : Array.isArray(worker) ? (typeof worker[0] === "function" ? worker[0](req, call) : worker[0]!) : worker;
  };
  let fx = await createHubFixture({ http, enableLocalEnv: true, config: { maxConcurrentWorkers: 2 }, orchestrator, worker: wrapped });
  const dispatch = (commandId: string, at: number, repeatEverySeconds?: number) =>
    fx.hub.dispatchTicket({
      commandId, title: commandId, goal: `G_${commandId}`, scope: "目录", executeAt: new Date(at).toISOString(),
      ...(repeatEverySeconds === undefined ? {} : { repeatEverySeconds }),
    });
  const snap = async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))!;
  const tasks = () => fx.hub.listScheduledTasks();
  const waitTask = (fn: (list: Awaited<ReturnType<typeof tasks>>) => unknown) => waitFor(async () => fn(await tasks()));
  const up = (name: string, ownerId = "local") => fx.hub.uploads.saveUpload({ name, mimeType: "text/plain", bytes: Buffer.from("in"), ownerId });
  const restart = async () => {
    await fx.close();
    fx = await createHubFixture({
      enableLocalEnv: true, models: fx.models,
      config: { stateDir: fx.stateDir, identityDir: fx.identityDir, localEnvRoot: fx.localEnvRoot, maxConcurrentWorkers: 2 },
    });
    return fx.hub;
  };
  return { get hub() { return fx.hub; }, get api() { return fx.api; }, requests, dispatch, snap, tasks, waitTask, up, restart };
}

describe("Project Scheduler State Invariants", () => {
  it("serializes writers, enforces FIFO, isolates offline/subagent/cleanupPending & paths", () => {
    const [claim, rel] = [tryClaimSlot, releaseSlot];
    const [a, b, rd, oth] = [tkt("T1", "/p/shop"), tkt("T2", "/p/shop"), tkt("T3", "/p/shop", { readOnly: true }), tkt("T4", "/p/notes")];
    const s = mkState(a, b, rd, oth);
    eq(claim(s, a.id, 3), true);
    a.status = "running";
    eq([claim(s, b.id, 3), claim(s, rd.id, 3)], [false, true]);
    rd.status = "running";
    eq([claim(s, oth.id, 3), computeSlotSummary(s, 3).used, s.slots.writeHolders], [true, 3, [a.id, oth.id]]);
    rel(s, a.id);
    a.status = "ready";
    eq(claim(s, b.id, 3), true);

    const [par, nest] = [tkt("T1", "/p/shop"), tkt("T2", "/p/shop/web")];
    const s2 = mkState(par, nest);
    eq([claim(s2, nest.id, 4), claim(s2, par.id, 4)], [false, true]);
    par.status = "running";
    eq(claim(s2, nest.id, 4), false);
    rel(s2, par.id);
    par.status = "ready";
    eq(claim(s2, nest.id, 4), true);

    const occ = tkt("T1", "/p/shop", { status: "running" });
    const s3 = mkState(occ, tkt("T2", "/p/shop"), tkt("T3", "/p/off", { envId: "offline" }), tkt("T4", "/p/notes"));
    s3.slots.holders.push(occ.id);
    eq([claim(s3, "T4", 2, { isRunnable: (c) => c.envId !== "offline" }), s3.slots.holders], [true, ["T1", "T4"]]);

    const p = tkt("T1", "/p/shop", { status: "pausing" });
    const s4 = mkState(p, tkt("T2", "/p/notes"));
    s4.slots.holders = [p.id];
    const child: SubagentRecord = {
      id: "T1:S-01", name: "c", role: "checker", roleLabel: "c", ticketId: "T1",
      parentConversationId: 2, conversationId: 3, readOnly: true, runs: 1, createdAt: 1, updatedAt: 1, state: "running",
    };
    s4.subagents![child.id] = child;
    eq([hasActiveSubagents(s4, p.id), rel(s4, p.id), claim(s4, "T2", 1)], [true, false, false]);
    child.state = "waiting";
    Object.assign(p, { status: "waiting", waiting: { reason: "user", since: 1 } });
    eq([rel(s4, p.id), claim(s4, "T2", 1)], [true, true]);

    const old = tkt("T1", "/p/shop", { status: "waiting", cleanupPending: true });
    const s5 = mkState(old, tkt("T2", "/p/shop"), tkt("T3", "/p/notes"));
    s5.slots.holders = [old.id];
    eq(rel(s5, old.id), true);
    mo(s5.slots, { holders: [], writeHolders: ["T1"] });
    eq([claim(s5, "T2", 1), claim(s5, "T3", 1)], [false, true]);
    old.cleanupPending = false;
    eq(releaseProjectWrite(s5, old.id), true);
    rel(s5, "T3");
    s5.tickets.T3!.status = "ready";
    eq(claim(s5, "T2", 1), true);

    for (const [t1, t2, exp] of [
      [tkt("T1", "C:\\Work\\Shop"), tkt("T2", "c:/work/shop/web"), true],
      [tkt("T1", "/p/shop"), tkt("T2", "/p/shopping"), false],
      [tkt("T1", "/link", { directoryId: "inode:42" }), tkt("T2", "/act", { directoryId: "inode:42" }), true],
      [tkt("T1", "/p/shop"), tkt("T2", "/p/shop", { envId: "remote" }), false],
    ] as const) eq(ticketsShareWriteScope(t1, t2), exp);

    const w = tkt("T1", "/p/shop", { status: "waiting", projectId: "P1", waiting: { reason: "env", since: 1 } });
    const s6 = mkState(w);
    const topic: TopicSummary = { id: "t", conversationId: 2, title: "w", projectId: "P1", createdAt: 1, updatedAt: 1 };
    s6.topics = { t: topic, del: { ...topic, id: "del", deletedAt: 2 } };
    eq([listSortedTopics(s6), isTicketUnfinished(w)], [[topic], true]);
    mo(toTicketCardView(w, []), { projectId: "P1", waiting: { reason: "env" } });
    w.status = "stopped";
    eq(isTicketUnfinished(w), false);
  });
});

describe("Durable Project Worker Scheduling", () => {
  it("skips deleted-origin rearm, parks kulo_report blockers & preserves preexisting waits", async () => {
    let h1!: Harness;
    let delP: Promise<void> | undefined;
    const m1 = await runSched({
      onTicketSettled: () => {
        delP ??= h1.commit(async (tx) => void ((await tx.doc(KuloStateDoc)).topics!.origin!.deletedAt = Date.now()), ctx);
      },
      seed: (s, rId, [wId]) => {
        s.topics = { origin: { id: "origin", title: "o", conversationId: rId, createdAt: 1, updatedAt: 1 } };
        return [{ t: tkt("T1", "/s", { workerConversationId: wId, originTopicId: "origin", originConversationId: rId, schedule: { executeAt: Date.now() - 1000, repeatEverySeconds: 60, nextRunAt: null } }) }];
      },
    });
    h1 = m1.h;
    await m1.waitDone();
    await delP;
    const s1 = await m1.snap();
    mo(s1.tickets.T1, { status: "ready", schedule: { nextRunAt: null } });
    eq(s1.tickets.T1?.waiting, undefined);

    const q = "8080 还是 9090？";
    let wReqs = 0;
    const relays: string[] = [];
    const wExt = createWorkerExtension({ getIdentityDir: () => path.join(os.tmpdir(), "kulo-sid"), getMemoryConfig: () => resolveHubConfig({ memory: { enabled: false } }).memory });
    const m2 = await runSched({
      extraExts: [wExt], workerExts: [wExt],
      respond: (req) => {
        const txt = allUserText(req);
        if (txt.includes("[KULO_WORKER_RELAY]")) {
          relays.push(txt);
          return textTurn(q);
        }
        wReqs += 1;
        return toolTurn("kulo_report", { state: "blocked", summary: "确认", question: q });
      },
      seed: (s, _r, [wId]) => {
        s.conversationToTicket[String(wId)] = "T1";
        return [{ t: tkt("T1", "/s", { workerConversationId: wId }) }];
      },
    });
    await m2.waitDone();
    await m2.root.waitForIdle(ctx);
    const s2 = await m2.snap();
    mo(s2.tickets.T1, { status: "waiting", waiting: { reason: "coordinator", detail: q }, latestReport: { state: "blocked", question: q } });
    eq([s2.slots.holders, wReqs], [[], 1]);
    expect(relays[0]).toContain(`Blocking Question: ${q}`);
    mo((await m2.root.entries({}, 20, undefined, ctx)).items.find(WorkerRelayEntry.is)?.data, { state: "blocked", question: q });

    const m3 = await runSched({
      maxWorkers: 0, noWorker: true,
      seed: (s) => {
        Object.assign(s.slots, SLOTS1);
        return [{ t: tkt("T1", "/s", { status: "blocked", waiting: { reason: "user", since: 1, detail: "确认" }, latestReport: { state: "blocked", summary: "等", question: "确认", at: 1 } }) }];
      },
    });
    await m3.waitDone();
    const s3 = await m3.snap();
    mo(s3.tickets.T1, { status: "waiting", waiting: { reason: "user", detail: "确认" } });
    mo(s3.slots, { holders: [], writeHolders: [] });
  });

  it.each([false, true])("admits queued instructions once without clearing newer (replace=%s)", async (replace) => {
    let h!: Harness;
    let repP: Promise<unknown> | undefined;
    const adm: Array<{ text: string; attachments: string[] }> = [];
    const pUp = {
      buildMultimodalContent: (text: string, attachments: string[]) => {
        adm.push({ text, attachments });
        if (replace) {
          repP = h.commit(async (tx) => void Object.assign((await tx.doc(KuloStateDoc)).tickets.T1!, { resumePrompt: "newer", resumeAttachmentIds: ["new-att"] }), ctx);
        }
        return { content: text };
      },
    } as unknown as KuloUploadStore;
    const m = await runSched({
      uploads: pUp,
      seed: (_s, _r, [wId]) => [{ t: tkt("T1", "/s", { workerConversationId: wId, resumePrompt: "queued", resumeAttachmentIds: ["q-att"] }), input: { promptOverride: "orig", attachmentIds: ["o-att", "q-att"] } }],
    });
    h = m.h;
    await waitFor(async () => (await m.snap()).tickets.T1?.status === "ready");
    await repP;
    eq(adm, [{ text: "orig\n\n<follow_up>\nqueued\n</follow_up>", attachments: ["o-att", "q-att"] }]);
    const cur = (await m.snap()).tickets.T1!;
    expect(cur.completedAt).toBeGreaterThan(cur.createdAt);
    eq([cur.startedRunningAt, cur.resumePrompt, cur.resumeAttachmentIds], [undefined, replace ? "newer" : undefined, replace ? ["new-att"] : undefined]);
  });

  it("parks offline tickets, fences stale/aborted epochs & persists timed waits", async () => {
    let reqs = 0;
    const mOff = await runSched({
      online: { local: true, offline: false }, workerCount: 2,
      respond: () => {
        reqs += 1;
        return textTurn("done");
      },
      seed: (_s, _r, [w1, w2]) => [{ t: tkt("T1", "/o", { envId: "offline", workerConversationId: w1 }) }, { t: tkt("T2", "/n", { workerConversationId: w2 }) }],
    });
    await waitFor(async () => (await mOff.snap()).tickets.T2?.status === "ready");
    mo((await mOff.snap()).tickets.T1, { status: "waiting", waiting: { reason: "env" } });
    eq([(await mOff.workers[0]!.entries({}, 20, undefined, ctx)).items.length, reqs > 0], [0, true]);

    let stale = 0;
    const [entered, gate] = [createGate(), createGate()];
    const settled: string[] = [];
    const mEp = await runSched({
      beforeCreate: async () => {
        entered.resolve();
        await gate.promise;
      },
      onTicketSettled: (id) => settled.push(id),
      respond: () => {
        stale += 1;
        return textTurn("no");
      },
      seed: (_s, _r, [wId]) => [{ t: tkt("T1", "/s", { workerConversationId: wId }) }],
    });
    await entered.promise;
    await mEp.h.commit(async (tx) => void Object.assign((await tx.doc(KuloStateDoc)).tickets.T1!, { runEpoch: 2, activeTaskId: mEp.tids[0]! + 100 }), ctx);
    gate.resolve();
    await new Promise((r) => setTimeout(r, 80));
    mo((await mEp.snap()).slots, SLOTS1);
    eq([stale, settled], [0, []]);

    const mAb = await runSched({ maxWorkers: 0, noWorker: true, onTicketSettled: (id) => settled.push(id), seed: () => [{ t: tkt("T1", "/s") }] });
    await new Promise((r) => setTimeout(r, 30));
    await mAb.h.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      Object.assign(s.tickets.T1!, { runEpoch: 2, status: "running" });
      Object.assign(s.slots, SLOTS1);
    }, ctx);
    await mAb.h.abortTask(mAb.tids[0] as never, ctx);
    mo((await mAb.snap()).slots, SLOTS1);
    eq(settled, []);

    let wakes = 0;
    const parkExt = defineExtension({
      name: "p",
      tools: [defineTool({
        name: "park", description: "p", parameters: obj({}),
        execute: async (_a, api, c) => {
          await api.commit(async (tx) => void ((await tx.doc(KuloStateDoc)).tickets.T1!.waiting = { reason: "time", since: Date.now(), until: Date.now() + 900 }), c);
          return { output: [{ type: "text", text: "parked" }], control: { terminate: true } };
        },
      })],
    });
    let mTm!: Awaited<ReturnType<typeof runSched>>;
    mTm = await runSched({
      sqliteFile: path.join(useTempDir("kulo-tm-"), "s.sqlite"),
      extraExts: [parkExt], workerExts: [parkExt], respond: () => toolTurn("park", {}),
      resumeWaitingTicket: async (id, c) => {
        await mTm.h.commit(async (tx) => {
          const cand = (await tx.doc(KuloStateDoc)).tickets[id]!;
          if (cand.waiting?.reason !== "time") return;
          wakes += 1;
          Object.assign(cand, { runEpoch: cand.runEpoch + 1, status: "queued", waiting: undefined, activeTaskId: undefined });
        }, c);
      },
      seed: (_s, _r, [wId]) => [{ t: tkt("T1", "/s", { workerConversationId: wId }) }],
    });
    await waitFor(async () => (await mTm.snap()).tickets.T1?.status === "waiting");
    eq((await mTm.snap()).slots.holders, []);
    await mTm.reopen();
    await waitFor(() => wakes === 1);
    const after = await mTm.snap();
    mo(after.tickets.T1, { status: "queued", runEpoch: 2 });
    eq(after.slots.holders, []);
  });
});

describe("Scheduled Worker Tickets (Native Durable Waits & HTTP)", () => {
  it("atomically assigns conversations, rejects bad admission & repairs attachment scopes", async () => {
    const f = await openSchedHub();
    const convIds = async () => (await f.hub.harness.commit((tx) => tx.scanConversations({}, 100), ctx)).items.map((r) => Number(r.id));
    const orig = new Set(await convIds());
    const fut = new Date(Date.now() + 86_400_000).toISOString();
    await expect(f.hub.dispatchTicket({ commandId: "__proto__", title: "b", goal: "g", scope: "s" })).rejects.toMatchObject({ code: "invalid_command_id" });
    await expect(f.hub.dispatchTicket({ commandId: "bad-r", title: "r", goal: "g", scope: "s", executeAt: fut, supersedes: [{ ticketId: "missing", reason: "r" }] })).rejects.toThrow(/替代/);
    eq((await f.snap()).tickets, {});

    const submit = (commandId: string) => f.hub.dispatchTicket({ commandId, title: "t", goal: "g", scope: "ws", executeAt: fut });
    const [first, replay, indep] = await Promise.all([submit("first"), submit("first"), submit("indep")]);
    eq([replay.id === first.id, indep.id !== first.id], [true, true]);
    const recs = Object.values((await f.snap()).tickets);
    eq((await convIds()).filter((id) => !orig.has(id)).sort(), recs.map((t) => t.workerConversationId).sort());
    for (const rec of recs) {
      const ag = await f.hub.harness.snapshot(AgentDoc, rec.workerConversationId as ConversationId, ctx);
      const conv = (await f.hub.harness.conversation(rec.workerConversationId as ConversationId, ctx))!;
      const resolved = await conv.agent(ctx);
      const mand = await resolved.sections.find((s) => s.key === "kulo_worker_mandate")?.render(
        { conversationId: conv.id, agent: resolved, env: undefined, shown: {}, read: f.hub.harness }, ctx,
      );
      eq(ag?.cwd, rec.workspaceDir);
      expect(mand).toContain(rec.workspaceDir);
      expect(mand).toContain(rec.scratchDir!);
    }

    const [inp, oth] = [f.up("o.txt"), f.up("x.txt", "other")];
    const attP = { commandId: "att-r", title: "a", goal: "g", scope: "s", executeAt: fut, attachmentIds: [inp.id] };
    const origBind = f.hub.uploads.bindAttachments.bind(f.hub.uploads);
    vi.spyOn(f.hub.uploads, "bindAttachments").mockImplementation((refs, scope, ...rest) => {
      if (scope.startsWith("ticket:")) throw new Error("meta fail");
      origBind(refs, scope, ...rest);
    });
    await expect(f.hub.dispatchTicket(attP)).rejects.toThrow("meta fail");
    vi.restoreAllMocks();
    await f.restart();
    const otherT = await f.hub.createTopic("other");
    await expect(f.hub.dispatchTicket({ ...attP, originConversationId: otherT.conversationId })).rejects.toMatchObject({ code: "dispatch_command_conflict" });
    const attC = await f.hub.dispatchTicket({ ...attP, attachmentIds: [oth.id] });
    const attW = (await f.snap()).tickets[attC.id]!.workerConversationId;
    expect(f.hub.uploads.getUpload(inp.id)?.record.referenceScopes).toEqual(expect.arrayContaining([`conversation:${attW}`, `ticket:${attC.id}`]));
    eq(f.hub.uploads.getUpload(oth.id)?.record.referenceScopes, []);

    const eb = f.hub.getSettingsView().blocks.executor;
    await f.hub.updateSettingsBlock("executor", eb.revision, { ...eb.value, paused: true });
    eq((await submit("first")).id, first.id);
    await expect(submit("new-p")).rejects.toThrow(/派发当前已暂停/);

    const seenSc: string[][] = [];
    let aId = "";
    const f2 = await openSchedHub(() => {
      seenSc.push(f2.hub.uploads.getUpload(aId)?.record.referenceScopes ?? []);
      return reportTurn("完成");
    });
    aId = f2.up("w.txt").id;
    vi.spyOn(f2.hub.uploads, "bindAttachments").mockImplementationOnce(() => {
      throw new Error("interrupted");
    });
    await expect(f2.hub.dispatchTicket({
      commandId: "s-att", title: "s", goal: "g", scope: "s", executeAt: new Date(Date.now() + 900).toISOString(), attachmentIds: [aId],
    })).rejects.toThrow("interrupted");
    const [adm] = Object.values((await f2.snap()).tickets);
    await f2.restart();
    await f2.waitTask((l) => l.some((e) => e.id === adm!.id && e.status === "ready"));
    expect(seenSc[0]).toEqual(expect.arrayContaining([`conversation:${adm!.workerConversationId}`, `ticket:${adm!.id}`]));
  });

  it("creates from chat, defers follow-ups, repeats serially & fences delete/offline/HTTP", async () => {
    let stage = 0;
    let execAt = 0;
    const fChat = await openSchedHub(() => reportTurn("完成"), (req) => {
      if (stage++ === 0) return toolTurn("kulo_status", {});
      if (stage > 2) return "收到";
      const snap = JSON.parse(toolResultText(toolResults(req, "kulo_status")[0]) || "{}");
      eq(snap.time_zone, Intl.DateTimeFormat().resolvedOptions().timeZone);
      execAt = Date.parse(snap.current_time) + 900;
      return toolTurn("kulo_dispatch", { command_id: "c-s", title: "整理", goal: "G_c", scope: "目录", execute_at: new Date(execAt).toISOString() });
    });
    await sendAndWait(fChat.hub, "整理资料", { requestId: "c-ch" });
    const created = (await fChat.tasks())[0]!;
    mo(created, { status: "waiting", schedule: { executeAt: execAt, nextRunAt: execAt }, waiting: { reason: "time", until: execAt } });
    await fChat.hub.steerTicket({ commandId: "add-r", ticketId: created.id, text: "ALSO_CHECK_REFERENCES" });
    eq(fChat.requests, []);
    const before = (await fChat.snap()).tickets[created.id]!;
    await waitFor(async () => (await fChat.hub.harness.commit((tx) => tx.task(before.activeTaskId as never), ctx))?.state.status === "sleeping");
    await fChat.restart();
    await fChat.waitTask((l) => l[0]?.status === "ready");
    eq(fChat.requests.length, 1);
    expect(JSON.stringify(fChat.requests[0]?.messages)).toContain("ALSO_CHECK_REFERENCES");

    const gate = createGate();
    let runs = 0;
    const fRep = await openSchedHub(async () => {
      if (++runs === 1) await gate.promise;
      return reportTurn("done");
    });
    const anchor = Date.now() + 100;
    const repC = await fRep.dispatch("rep", anchor, 1);
    await waitFor(() => runs === 1);
    eq((await fRep.tasks())[0]?.schedule?.nextRunAt, null);
    await new Promise((r) => setTimeout(r, 2150));
    eq(runs, 1);
    const fin = Date.now();
    gate.resolve();
    await fRep.waitTask((l) => l[0]?.schedule?.nextRunAt != null);
    const nextRun = (await fRep.tasks())[0]!.schedule!.nextRunAt!;
    eq([nextRun > fin, (nextRun - anchor) % 1000], [true, 0]);
    await waitFor(() => runs === 2);
    await fRep.hub.stopScheduledTask(repC.id);
    mo((await fRep.tasks())[0], { status: "stopped", schedule: { nextRunAt: null } });

    const fM = await openSchedHub(undefined, undefined, true);
    const base = { commandId: "inv", title: "i", goal: "g", scope: "s" };
    const nowIso = new Date().toISOString();
    for (const bad of [
      { executeAt: "not-a-date" }, { executeAt: "2026-11-16T09:00:00" }, { executeAt: "2026-99-99T00:00:00Z" },
      { repeatEverySeconds: 60 }, { executeAt: nowIso, repeatEverySeconds: 0 }, { executeAt: nowIso, repeatEverySeconds: -1 },
      { executeAt: nowIso, repeatEverySeconds: 0.5 }, { executeAt: nowIso, repeatEverySeconds: Number.MAX_SAFE_INTEGER },
    ]) await expect(fM.hub.dispatchTicket({ ...base, ...bad })).rejects.toMatchObject({ status: 400, code: "invalid_schedule" });

    const ht = await fM.dispatch("http", Date.now() + 60_000, 60);
    const api = fM.api!;
    for (const [m, p] of [["GET", ST_API], ["POST", `${ST_API}/${ht.id}/stop`], ["DELETE", `${ST_API}/${ht.id}`]] as const) {
      eq((await api.request(m, p, { token: null })).status, 401);
    }
    eq((await api.get<any>(ST_API)).data.tasks, [expect.objectContaining({ id: ht.id })]);
    for (let i = 0; i < 2; i++) eq((await api.post<any>(`${ST_API}/${ht.id}/stop`)).data.task.status, "stopped");
    for (let i = 0; i < 2; i++) eq((await api.del(`${ST_API}/${ht.id}`)).status, 200);
    eq((await api.get<any>(ST_API)).data, { tasks: [] });
    for (const [m, p, b] of [["POST", `${ST_API}/${ht.id}/stop`, undefined], ["DELETE", `${ST_API}/missing`, undefined], ["POST", ST_API, {}]] as const) {
      eq((await api.request(m, p, { body: b })).status, 404);
    }

    const due = Date.now() + 900;
    const [stopped, deleted] = [await fM.dispatch("sk", due, 1), await fM.dispatch("dh", due, 1)];
    await fM.hub.stopScheduledTask(stopped.id);
    const ep = (await fM.snap()).tickets[stopped.id]!.runEpoch;
    await fM.hub.stopScheduledTask(stopped.id);
    eq((await fM.snap()).tickets[stopped.id]!.runEpoch, ep);
    await fM.hub.deleteScheduledTask(deleted.id);
    eq((await fM.tasks()).map((i) => i.id), [stopped.id]);
    await fM.restart();
    await new Promise((r) => setTimeout(r, Math.max(0, due - Date.now()) + 150));
    eq(fM.requests, []);
    mo((await fM.snap()).tickets[deleted.id], { status: "stopped", schedule: { nextRunAt: null, deletedAt: expect.any(Number) } });

    const doneO = await fM.dispatch("do", Date.now() + 50);
    await fM.waitTask((l) => l.find((t) => t.id === doneO.id)?.status === "ready");
    await fM.hub.deleteScheduledTask(doneO.id);
    mo((await fM.snap()).tickets[doneO.id], { status: "ready", latestReport: { state: "ready", summary: "完成" }, schedule: { deletedAt: expect.any(Number) } });

    const fOff = await openSchedHub();
    const offC = await fOff.dispatch("off", Date.now() + 180);
    const origD = fOff.hub.envManager.getEnvDescriptor.bind(fOff.hub.envManager);
    const offSpy = vi.spyOn(fOff.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const v = origD(id);
      return v ? { ...v, online: false } : v;
    });
    await fOff.waitTask((l) => l[0]?.waiting?.reason === "env");
    eq(fOff.requests, []);
    offSpy.mockRestore();
    await fOff.restart();
    await fOff.waitTask((l) => l[0]?.status === "ready");
    eq((await fOff.tasks())[0]?.envId, offC.envId);
  });

  it.each(["report", "wait"] as const)("relays scheduled question once after kulo_%s & fences repeat deletion", async (mode) => {
    const q = "是否授权？";
    const f = await openSchedHub(() =>
      mode === "report" ? toolTurn("kulo_report", { state: "blocked", summary: "授权", question: q }) : toolTurn("kulo_wait", { reason: "user", detail: q }));
    const card = await f.dispatch(`q-${mode}`, Date.now() + 50, 1);
    const expR = mode === "report" ? "coordinator" : "user";
    await f.waitTask((l) => l[0]?.waiting?.reason === expR);
    await waitFor(async () => (await f.hub.rootConversation.context(ctx)).entries.filter(WorkerRelayEntry.is).length === 1);
    await f.hub.rootConversation.waitForIdle(ctx);
    mo((await f.hub.rootConversation.context(ctx)).entries.filter(WorkerRelayEntry.is)[0]?.data, { ticketId: card.id, state: "blocked", question: q });
    mo((await f.tasks())[0], { status: "waiting", waiting: { reason: expR, detail: q }, schedule: { nextRunAt: null } });
    if (mode === "report") {
      const gate = createGate();
      let ent = false;
      const fD = await openSchedHub(async () => {
        ent = true;
        await gate.promise;
        return reportTurn("done");
      });
      const dc = await fD.dispatch("dr", Date.now() + 50, 1);
      await waitFor(() => ent);
      const rm = fD.hub.deleteScheduledTask(dc.id);
      await waitFor(async () => (await fD.hub.getBoardSnapshot()).tickets[0]?.status === "stopped");
      gate.resolve();
      await rm;
      eq([await fD.tasks(), (await fD.snap()).tickets[dc.id]?.schedule?.nextRunAt], [[], null]);
      await fD.restart();
      eq(fD.requests.length, 1);
    }
  });
});
