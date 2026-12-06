import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { AgentDoc, Harness, MemoryStorage, createRegistry, defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import type { EnvManager } from "@kulo/env";
import type { SubagentRecord, TicketRecord, TopicSummary } from "@kulo/protocol";
import { KuloStateDoc, WorkerRelayEntry } from "@kulo/hub";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import {
  computeSlotSummary, hasActiveSubagents, isTicketUnfinished, listSortedTopics,
  releaseProjectWrite, releaseSlot, ticketsShareWriteScope, toTicketCardView, tryClaimSlot, type KuloDurableState,
} from "../packages/hub/src/state.js";
import { createWorkerExtension } from "../packages/hub/src/tools-worker.js";
import type { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { createHubFixture, reportTurn, toolTurn, type ScriptedHandler } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const model = { provider: "openai", modelId: "gpt-4o" };
const uploads = { buildMultimodalContent: (content: string) => ({ content }) } as unknown as KuloUploadStore;

afterEach(() => {
  vi.restoreAllMocks();
});

const ticket = (id: string, workspaceDir = `/p/${id}`, extra: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `c:${id}`, title: id, goal: id, scope: workspaceDir, role: "coder", status: "queued",
  envId: "local", workspaceDir, workerConversationId: 2, runEpoch: 1, createdAt: Number(id.replace(/\D/g, "")) || 1, updatedAt: 1, ...extra,
});
const makeState = (...tickets: TicketRecord[]): KuloDurableState => ({
  nextTicketNumber: 1, tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
  commandIndex: {}, conversationToTicket: {}, subagents: {}, topics: {}, slots: { holders: [] },
});
const mkEnvMgr = (online: Record<string, boolean>, beforeCreate?: () => Promise<void>): EnvManager => ({
  getEnvDescriptor: (id: string) => ({ id, online: Boolean(online[id]) }),
  createWorkerExecutionEnv: () => ({
    createDir: async () => {
      await beforeCreate?.();
      return { ok: true, value: undefined };
    },
  }),
}) as unknown as EnvManager;

const fauxModels = (fn: (req: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>) => {
  const f = fauxProvider({ provider: "openai", models: [{ id: "gpt-4o" }] });
  const m = createModels();
  m.setProvider(f.provider);
  f.setResponses(Array.from({ length: 12 }, () => fn));
  return m;
};

type WorkerTask = ReturnType<typeof createWorkerTicketTask>;

async function runSched(opts: {
  workerTask: WorkerTask; models?: ReturnType<typeof createModels>;
  extraExts?: ReturnType<typeof defineExtension>[]; workerExts?: ReturnType<typeof defineExtension>[];
  noWorker?: boolean; workerCount?: number;
  seed: (s: KuloDurableState, rId: number, wIds: number[]) => Array<{ t: TicketRecord; input?: Record<string, unknown> }>;
  harness?: Harness;
}) {
  let h = opts.harness;
  if (!h) {
    const reg = createRegistry();
    for (const ext of opts.extraExts ?? []) reg.install(ext);
    reg.install(defineExtension({ name: "test-sched", tasks: [opts.workerTask] }));
    h = await Harness.open(new MemoryStorage(), { models: opts.models ?? createModels(), registry: reg }, ctx);
    registerCleanup(() => h!.close(ctx));
  }
  const root = await h.root(ctx, { agent: { model, ...(opts.workerExts ? { extensions: [] } : {}) } });
  const workers = opts.noWorker ? [] : await Promise.all(Array.from({ length: opts.workerCount ?? 1 }, () =>
    h!.createConversation({ ownership: { kind: "ownerless" }, agent: { model, ...(opts.workerExts ? { extensions: opts.workerExts } : {}) } }, ctx),
  ));
  const tids: number[] = [];
  await root.commit(async (tx) => {
    const s = await tx.doc(KuloStateDoc);
    for (const itm of opts.seed(s, Number(root.id), workers.map((w) => Number(w.id)))) {
      const tid = Number(await tx.createTask(
        opts.workerTask,
        { ticketId: itm.t.id, runEpoch: 1, promptOverride: null, ...itm.input },
        { ownership: { kind: "conversation" }, background: true },
      ));
      itm.t.activeTaskId = tid;
      s.tickets[itm.t.id] = itm.t;
      tids.push(tid);
    }
  }, ctx);
  h.resume();
  const waitDone = (idx = 0) => waitFor(async () => (await h!.commit((tx) => tx.task(tids[idx] as never), ctx))?.state.status === "terminal");
  const snap = async () => (await h!.snapshot(KuloStateDoc, ctx))!;
  return { h, root, workers, tids, waitDone, snap };
}

async function openSchedHub(worker: ScriptedHandler = () => reportTurn("完成"), orchestrator: ScriptedHandler = "收到", http = false) {
  const requests: TranscriptContext[] = [];
  const wrapped: ScriptedHandler = async (req, call) => {
    requests.push(req);
    if (typeof worker === "function") return worker(req, call);
    return Array.isArray(worker) ? (typeof worker[0] === "function" ? worker[0](req, call) : worker[0]!) : worker;
  };
  let fx = await createHubFixture({ http, enableLocalEnv: true, config: { maxConcurrentWorkers: 2 }, orchestrator, worker: wrapped });
  const dispatch = (commandId: string, at: number, repeatEverySeconds?: number) =>
    fx.hub.dispatchTicket({
      commandId, title: commandId, goal: `G_${commandId}`, scope: "目录",
      executeAt: new Date(at).toISOString(),
      ...(repeatEverySeconds === undefined ? {} : { repeatEverySeconds }),
    });
  const snap = async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))!;
  return {
    get hub() { return fx.hub; },
    get api() { return fx.api; },
    requests, dispatch, snap, close: () => fx.close(),
    reopen: async () => {
      fx = await createHubFixture({
        enableLocalEnv: true,
        config: { stateDir: fx.stateDir, identityDir: fx.identityDir, localEnvRoot: fx.localEnvRoot, maxConcurrentWorkers: 2 },
        models: fx.models,
      });
      return fx.hub;
    },
  };
}

describe("Project Scheduler State Invariants", () => {
  it("serializes writers, enforces FIFO, isolates offline/subagent/cleanupPending, and normalizes paths", () => {
    const [a, b, rd, oth] = [ticket("T1", "/p/shop"), ticket("T2", "/p/shop"), ticket("T3", "/p/shop", { readOnly: true }), ticket("T4", "/p/notes")];
    const s = makeState(a, b, rd, oth);
    expect(tryClaimSlot(s, a.id, 3)).toBe(true);
    a.status = "running";
    expect([tryClaimSlot(s, b.id, 3), tryClaimSlot(s, rd.id, 3)]).toEqual([false, true]);
    rd.status = "running";
    expect([tryClaimSlot(s, oth.id, 3), computeSlotSummary(s, 3).used]).toEqual([true, 3]);
    expect(s.slots.writeHolders).toEqual([a.id, oth.id]);
    releaseSlot(s, a.id);
    a.status = "ready";
    expect(tryClaimSlot(s, b.id, 3)).toBe(true);

    const [par, nest] = [ticket("T1", "/p/shop"), ticket("T2", "/p/shop/web")];
    const s2 = makeState(par, nest);
    expect([tryClaimSlot(s2, nest.id, 4), tryClaimSlot(s2, par.id, 4)]).toEqual([false, true]);
    par.status = "running";
    expect(tryClaimSlot(s2, nest.id, 4)).toBe(false);
    releaseSlot(s2, par.id);
    par.status = "ready";
    expect(tryClaimSlot(s2, nest.id, 4)).toBe(true);

    const occ = ticket("T1", "/p/shop", { status: "running" });
    const s3 = makeState(occ, ticket("T2", "/p/shop"), ticket("T3", "/p/off", { envId: "offline" }), ticket("T4", "/p/notes"));
    s3.slots.holders.push(occ.id);
    expect(tryClaimSlot(s3, "T4", 2, { isRunnable: (c) => c.envId !== "offline" })).toBe(true);
    expect(s3.slots.holders).toEqual(["T1", "T4"]);

    const p = ticket("T1", "/p/shop", { status: "pausing" });
    const s4 = makeState(p, ticket("T2", "/p/notes"));
    s4.slots.holders = [p.id];
    const child: SubagentRecord = {
      id: "T1:S-01", name: "c", role: "checker", roleLabel: "c", ticketId: "T1",
      parentConversationId: 2, conversationId: 3, readOnly: true, runs: 1, createdAt: 1, updatedAt: 1, state: "running",
    };
    s4.subagents![child.id] = child;
    expect([hasActiveSubagents(s4, p.id), releaseSlot(s4, p.id), tryClaimSlot(s4, "T2", 1)]).toEqual([true, false, false]);
    child.state = "waiting";
    p.status = "waiting";
    p.waiting = { reason: "user", since: 1 };
    expect([releaseSlot(s4, p.id), tryClaimSlot(s4, "T2", 1)]).toEqual([true, true]);

    const old = ticket("T1", "/p/shop", { status: "waiting", cleanupPending: true });
    const s5 = makeState(old, ticket("T2", "/p/shop"), ticket("T3", "/p/notes"));
    s5.slots.holders = [old.id];
    expect(releaseSlot(s5, old.id)).toBe(true);
    expect(s5.slots).toMatchObject({ holders: [], writeHolders: ["T1"] });
    expect([tryClaimSlot(s5, "T2", 1), tryClaimSlot(s5, "T3", 1)]).toEqual([false, true]);
    old.cleanupPending = false;
    expect(releaseProjectWrite(s5, old.id)).toBe(true);
    releaseSlot(s5, "T3");
    s5.tickets.T3!.status = "ready";
    expect(tryClaimSlot(s5, "T2", 1)).toBe(true);

    for (const [t1, t2, exp] of [
      [ticket("T1", "C:\\Work\\Shop"), ticket("T2", "c:/work/shop/web"), true],
      [ticket("T1", "/p/shop"), ticket("T2", "/p/shopping"), false],
      [ticket("T1", "/link", { directoryId: "inode:42" }), ticket("T2", "/act", { directoryId: "inode:42" }), true],
      [ticket("T1", "/p/shop"), ticket("T2", "/p/shop", { envId: "remote" }), false],
    ] as const) expect(ticketsShareWriteScope(t1, t2)).toBe(exp);

    const w = ticket("T1", "/p/shop", { status: "waiting", projectId: "P1", waiting: { reason: "env", since: 1 } });
    const s6 = makeState(w);
    const topic: TopicSummary = { id: "t", conversationId: 2, title: "w", projectId: "P1", createdAt: 1, updatedAt: 1 };
    s6.topics = { t: topic, del: { ...topic, id: "del", deletedAt: 2 } };
    expect(listSortedTopics(s6)).toEqual([topic]);
    expect(toTicketCardView(w, [])).toMatchObject({ projectId: "P1", waiting: { reason: "env" } });
    expect(isTicketUnfinished(w)).toBe(true);
    w.status = "stopped";
    expect(isTicketUnfinished(w)).toBe(false);
  });
});

describe("Durable Project Worker Scheduling", () => {
  it("skips deleted-origin rearm, parks kulo_report blockers, and preserves preexisting waits", async () => {
    let h1!: Harness;
    let delP: Promise<void> | undefined;
    const wt1 = createWorkerTicketTask({
      envManager: mkEnvMgr({ local: true }), uploads, getMaxConcurrentWorkers: () => 1,
      onTicketSettled: () => {
        delP ??= h1.commit(async (tx) => {
          (await tx.doc(KuloStateDoc)).topics!.origin!.deletedAt = Date.now();
        }, ctx);
      },
    });
    const m1 = await runSched({
      workerTask: wt1, models: fauxModels(() => fauxAssistantMessage([fauxText("done")])),
      seed: (s, rId, [wId]) => {
        s.topics = { origin: { id: "origin", title: "o", conversationId: rId, createdAt: 1, updatedAt: 1 } };
        return [{
          t: ticket("T1", "/s", {
            workerConversationId: wId, originTopicId: "origin", originConversationId: rId,
            schedule: { executeAt: Date.now() - 1000, repeatEverySeconds: 60, nextRunAt: null },
          }),
        }];
      },
    });
    h1 = m1.h;
    await m1.waitDone();
    await delP;
    const s1 = await m1.snap();
    expect(s1.tickets.T1).toMatchObject({ status: "ready", schedule: { nextRunAt: null } });
    expect(s1.tickets.T1?.waiting).toBeUndefined();

    const q = "8080 还是 9090？";
    let wReqs = 0;
    const relays: string[] = [];
    const wExt = createWorkerExtension({ getIdentityDir: () => path.join(os.tmpdir(), "kulo-sid"), getMemoryConfig: () => resolveHubConfig({ memory: { enabled: false } }).memory });
    const wt2 = createWorkerTicketTask({ envManager: mkEnvMgr({ local: true }), uploads, getMaxConcurrentWorkers: () => 1 });
    const m2 = await runSched({
      workerTask: wt2, extraExts: [wExt], workerExts: [wExt],
      models: fauxModels((req) => {
        const txt = req.messages.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
        if (txt.includes("[KULO_WORKER_RELAY]")) {
          relays.push(txt);
          return fauxAssistantMessage([fauxText(q)]);
        }
        wReqs += 1;
        return toolTurn("kulo_report", { state: "blocked", summary: "确认", question: q });
      }),
      seed: (s, _r, [wId]) => {
        s.conversationToTicket[String(wId)] = "T1";
        return [{ t: ticket("T1", "/s", { workerConversationId: wId }) }];
      },
    });
    await m2.waitDone();
    await m2.root.waitForIdle(ctx);
    const s2 = await m2.snap();
    expect(s2.tickets.T1).toMatchObject({ status: "waiting", waiting: { reason: "coordinator", detail: q }, latestReport: { state: "blocked", question: q } });
    expect([s2.slots.holders, wReqs]).toEqual([[], 1]);
    expect(relays[0]).toContain(`Blocking Question: ${q}`);
    expect((await m2.root.entries({}, 20, undefined, ctx)).items.find(WorkerRelayEntry.is)?.data).toMatchObject({ state: "blocked", question: q });

    const m3 = await runSched({
      workerTask: createWorkerTicketTask({ envManager: mkEnvMgr({ local: true }), uploads, getMaxConcurrentWorkers: () => 0 }),
      noWorker: true,
      seed: (s) => {
        s.slots.holders = ["T1"];
        s.slots.writeHolders = ["T1"];
        return [{
          t: ticket("T1", "/s", {
            status: "blocked", waiting: { reason: "user", since: 1, detail: "确认" },
            latestReport: { state: "blocked", summary: "等", question: "确认", at: 1 },
          }),
        }];
      },
    });
    await m3.waitDone();
    const s3 = await m3.snap();
    expect(s3.tickets.T1).toMatchObject({ status: "waiting", waiting: { reason: "user", detail: "确认" } });
    expect(s3.slots).toMatchObject({ holders: [], writeHolders: [] });
  });

  it.each([false, true])("admits queued instructions once without clearing newer (replace=%s)", async (replace) => {
    let h!: Harness;
    let repP: Promise<unknown> | undefined;
    const adm: Array<{ text: string; attachments: string[] }> = [];
    const pUp = {
      buildMultimodalContent: (text: string, attachments: string[]) => {
        adm.push({ text, attachments });
        if (replace) {
          repP = h.commit(async (tx) => {
            const t = (await tx.doc(KuloStateDoc)).tickets.T1!;
            t.resumePrompt = "newer";
            t.resumeAttachmentIds = ["new-att"];
          }, ctx);
        }
        return { content: text };
      },
    } as unknown as KuloUploadStore;
    const m = await runSched({
      workerTask: createWorkerTicketTask({ envManager: mkEnvMgr({ local: true }), uploads: pUp, getMaxConcurrentWorkers: () => 1 }),
      models: fauxModels(() => fauxAssistantMessage([fauxText("done")])),
      seed: (_s, _r, [wId]) => [{
        t: ticket("T1", "/s", { workerConversationId: wId, resumePrompt: "queued", resumeAttachmentIds: ["q-att"] }),
        input: { promptOverride: "orig", attachmentIds: ["o-att", "q-att"] },
      }],
    });
    h = m.h;
    await waitFor(async () => (await m.snap()).tickets.T1?.status === "ready");
    await repP;
    expect(adm).toEqual([{ text: "orig\n\n<follow_up>\nqueued\n</follow_up>", attachments: ["o-att", "q-att"] }]);
    const cur = (await m.snap()).tickets.T1!;
    expect(cur.completedAt).toBeGreaterThan(cur.createdAt);
    expect([cur.startedRunningAt, cur.resumePrompt, cur.resumeAttachmentIds]).toEqual([undefined, replace ? "newer" : undefined, replace ? ["new-att"] : undefined]);
  });

  it("parks offline tickets, fences stale/aborted epochs, and persists timed waits across SQLite restarts", async () => {
    let reqs = 0;
    const mOff = await runSched({
      workerTask: createWorkerTicketTask({ envManager: mkEnvMgr({ local: true, offline: false }), uploads, getMaxConcurrentWorkers: () => 1 }),
      models: fauxModels(() => {
        reqs += 1;
        return fauxAssistantMessage([fauxText("done")]);
      }),
      workerCount: 2,
      seed: (_s, _r, [w1, w2]) => [{ t: ticket("T1", "/o", { envId: "offline", workerConversationId: w1 }) }, { t: ticket("T2", "/n", { workerConversationId: w2 }) }],
    });
    await waitFor(async () => (await mOff.snap()).tickets.T2?.status === "ready");
    expect((await mOff.snap()).tickets.T1).toMatchObject({ status: "waiting", waiting: { reason: "env" } });
    expect((await mOff.workers[0]!.entries({}, 20, undefined, ctx)).items).toHaveLength(0);
    expect(reqs).toBeGreaterThan(0);

    let stale = 0;
    const [entered, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    registerCleanup(() => gate.resolve());
    const settled: string[] = [];
    const mEp = await runSched({
      workerTask: createWorkerTicketTask({
        envManager: mkEnvMgr({ local: true }, async () => {
          entered.resolve();
          await gate.promise;
        }),
        uploads, getMaxConcurrentWorkers: () => 1,
        onTicketSettled: (id) => {
          settled.push(id);
        },
      }),
      models: fauxModels(() => {
        stale += 1;
        return fauxAssistantMessage([fauxText("no")]);
      }),
      seed: (_s, _r, [wId]) => [{ t: ticket("T1", "/s", { workerConversationId: wId }) }],
    });
    await entered.promise;
    await mEp.h.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets.T1!;
      t.runEpoch = 2;
      t.activeTaskId = mEp.tids[0]! + 100;
    }, ctx);
    gate.resolve();
    await new Promise((r) => setTimeout(r, 80));
    expect((await mEp.snap()).slots).toMatchObject({ holders: ["T1"], writeHolders: ["T1"] });
    expect([stale, settled]).toEqual([0, []]);

    const mAb = await runSched({
      workerTask: createWorkerTicketTask({
        envManager: mkEnvMgr({ local: true }), uploads, getMaxConcurrentWorkers: () => 0,
        onTicketSettled: (id) => {
          settled.push(id);
        },
      }),
      noWorker: true, seed: () => [{ t: ticket("T1", "/s") }],
    });
    await new Promise((r) => setTimeout(r, 30));
    await mAb.h.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      Object.assign(s.tickets.T1!, { runEpoch: 2, status: "running" });
      s.slots.holders = ["T1"];
      s.slots.writeHolders = ["T1"];
    }, ctx);
    await mAb.h.abortTask(mAb.tids[0] as never, ctx);
    expect((await mAb.snap()).slots).toMatchObject({ holders: ["T1"], writeHolders: ["T1"] });
    expect(settled).toEqual([]);

    const dir = useTempDir("kulo-tm-");
    let tH!: Harness;
    let wakes = 0;
    const deadline = Date.now() + 900;
    const park = defineTool({
      name: "park", description: "p", parameters: obj({}),
      execute: async (_a, api, c) => {
        await api.commit(async (tx) => {
          (await tx.doc(KuloStateDoc)).tickets.T1!.waiting = { reason: "time", since: Date.now(), until: deadline };
        }, c);
        return { output: [{ type: "text", text: "parked" }], control: { terminate: true } };
      },
    });
    const parkExt = defineExtension({ name: "p", tools: [park] });
    const wtT = createWorkerTicketTask({
      envManager: mkEnvMgr({ local: true }), uploads, getMaxConcurrentWorkers: () => 1,
      resumeWaitingTicket: async (id, c) => {
        await tH.commit(async (tx) => {
          const cand = (await tx.doc(KuloStateDoc)).tickets[id]!;
          if (cand.waiting?.reason !== "time") return;
          wakes += 1;
          cand.runEpoch += 1;
          cand.status = "queued";
          cand.waiting = cand.activeTaskId = undefined;
        }, c);
      },
    });
    const reg = createRegistry();
    reg.install(parkExt);
    reg.install(defineExtension({ name: "ts", tasks: [wtT] }));
    const tModels = fauxModels(() => toolTurn("park", {}));
    const openSql = async () => Harness.open(await openNodeSqliteStorage(path.join(dir, "s.sqlite")), { models: tModels, registry: reg }, ctx);
    tH = await openSql();
    registerCleanup(() => tH.close(ctx));
    await runSched({ harness: tH, workerTask: wtT, workerExts: [parkExt], seed: (_s, _r, [wId]) => [{ t: ticket("T1", "/s", { workerConversationId: wId }) }] });
    await waitFor(async () => (await tH.snapshot(KuloStateDoc, ctx))?.tickets.T1?.status === "waiting");
    expect((await tH.snapshot(KuloStateDoc, ctx))?.slots.holders).toEqual([]);
    await tH.close(ctx);
    tH = await openSql();
    tH.resume();
    await waitFor(() => wakes === 1);
    expect((await tH.snapshot(KuloStateDoc, ctx))!.tickets.T1).toMatchObject({ status: "queued", runEpoch: 2 });
    expect((await tH.snapshot(KuloStateDoc, ctx))!.slots.holders).toEqual([]);
  });
});

describe("Scheduled Worker Tickets (Native Durable Waits & HTTP)", () => {
  it("atomically assigns conversations, rejects bad admission, and repairs/restores attachment scopes", async () => {
    const f = await openSchedHub();
    const convIds = async () => (await f.hub.harness.commit((tx) => tx.scanConversations({}, 100), ctx)).items.map((r) => Number(r.id));
    const orig = new Set(await convIds());
    const fut = new Date(Date.now() + 86_400_000).toISOString();

    await expect(f.hub.dispatchTicket({ commandId: "__proto__", title: "b", goal: "g", scope: "s" })).rejects.toMatchObject({ code: "invalid_command_id" });
    await expect(f.hub.dispatchTicket({ commandId: "bad-r", title: "r", goal: "g", scope: "s", executeAt: fut, supersedes: [{ ticketId: "missing", reason: "r" }] })).rejects.toThrow(/替代/);
    expect((await f.snap()).tickets).toEqual({});

    const submit = (commandId: string) => f.hub.dispatchTicket({ commandId, title: "t", goal: "g", scope: "ws", executeAt: fut });
    const [first, replay, indep] = await Promise.all([submit("first"), submit("first"), submit("indep")]);
    expect(replay.id).toBe(first.id);
    expect(indep.id).not.toBe(first.id);
    const recs = Object.values((await f.snap()).tickets);
    expect((await convIds()).filter((id) => !orig.has(id)).sort()).toEqual(recs.map((t) => t.workerConversationId).sort());
    for (const rec of recs) {
      const ag = await f.hub.harness.snapshot(AgentDoc, rec.workerConversationId as ConversationId, ctx);
      const conv = (await f.hub.harness.conversation(rec.workerConversationId as ConversationId, ctx))!;
      const resolved = await conv.agent(ctx);
      const mand = await resolved.sections.find((s) => s.key === "kulo_worker_mandate")?.render(
        { conversationId: conv.id, agent: resolved, env: undefined, shown: {}, read: f.hub.harness }, ctx,
      );
      expect(ag?.cwd).toBe(rec.workspaceDir);
      expect(mand).toContain(rec.workspaceDir);
      expect(mand).toContain(rec.scratchDir!);
    }

    const inp = f.hub.uploads.saveUpload({ name: "o.txt", mimeType: "text/plain", bytes: Buffer.from("in"), ownerId: "local" });
    const oth = f.hub.uploads.saveUpload({ name: "x.txt", mimeType: "text/plain", bytes: Buffer.from("o"), ownerId: "other" });
    const attP = { commandId: "att-r", title: "a", goal: "g", scope: "s", executeAt: fut, attachmentIds: [inp.id] };
    const origBind = f.hub.uploads.bindAttachments.bind(f.hub.uploads);
    vi.spyOn(f.hub.uploads, "bindAttachments").mockImplementation((refs, scope, ...rest) => {
      if (scope.startsWith("ticket:")) throw new Error("meta fail");
      origBind(refs, scope, ...rest);
    });
    await expect(f.hub.dispatchTicket(attP)).rejects.toThrow("meta fail");
    vi.restoreAllMocks();
    await f.close();
    await f.reopen();
    const otherT = await f.hub.createTopic("other");
    await expect(f.hub.dispatchTicket({ ...attP, originConversationId: otherT.conversationId })).rejects.toMatchObject({ code: "dispatch_command_conflict" });
    const attC = await f.hub.dispatchTicket({ ...attP, attachmentIds: [oth.id] });
    const attW = (await f.snap()).tickets[attC.id]!.workerConversationId;
    expect(f.hub.uploads.getUpload(inp.id)?.record.referenceScopes).toEqual(expect.arrayContaining([`conversation:${attW}`, `ticket:${attC.id}`]));
    expect(f.hub.uploads.getUpload(oth.id)?.record.referenceScopes).toEqual([]);

    const eb = f.hub.getSettingsView().blocks.executor;
    await f.hub.updateSettingsBlock("executor", eb.revision, { ...eb.value, paused: true });
    expect((await submit("first")).id).toBe(first.id);
    await expect(submit("new-p")).rejects.toThrow(/派发当前已暂停/);

    const seenSc: string[][] = [];
    let aId = "";
    const f2 = await openSchedHub(() => {
      seenSc.push(f2.hub.uploads.getUpload(aId)?.record.referenceScopes ?? []);
      return reportTurn("完成");
    });
    aId = f2.hub.uploads.saveUpload({ name: "w.txt", mimeType: "text/plain", bytes: Buffer.from("in"), ownerId: "local" }).id;
    vi.spyOn(f2.hub.uploads, "bindAttachments").mockImplementationOnce(() => {
      throw new Error("interrupted");
    });
    await expect(f2.hub.dispatchTicket({
      commandId: "s-att", title: "s", goal: "g", scope: "s",
      executeAt: new Date(Date.now() + 900).toISOString(), attachmentIds: [aId],
    })).rejects.toThrow("interrupted");
    const [adm] = Object.values((await f2.snap()).tickets);
    await f2.close();
    await f2.reopen();
    await waitFor(async () => (await f2.hub.listScheduledTasks()).some((e) => e.id === adm!.id && e.status === "ready"));
    expect(seenSc[0]).toEqual(expect.arrayContaining([`conversation:${adm!.workerConversationId}`, `ticket:${adm!.id}`]));
  });

  it("creates from chat, defers follow-ups, repeats serially, and fences delete/offline/validation/HTTP", async () => {
    let stage = 0;
    let execAt = 0;
    const fChat = await openSchedHub(() => reportTurn("完成"), (req) => {
      if (stage++ === 0) return toolTurn("kulo_status", {});
      if (stage > 2) return "收到";
      const st = req.messages.find((m) => m.role === "toolResult" && m.toolName === "kulo_status");
      const snap = JSON.parse(st && st.role === "toolResult" ? st.content.filter((p) => p.type === "text").map((p) => p.text).join("") : "{}");
      expect(snap.time_zone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
      execAt = Date.parse(snap.current_time) + 900;
      return toolTurn("kulo_dispatch", { command_id: "c-s", title: "整理", goal: "G_c", scope: "目录", execute_at: new Date(execAt).toISOString() });
    });
    await (await fChat.hub.sendUserMessage("整理资料", { requestId: "c-ch" })).wait(ctx);
    const created = (await fChat.hub.listScheduledTasks())[0]!;
    expect(created).toMatchObject({ status: "waiting", schedule: { executeAt: execAt, nextRunAt: execAt }, waiting: { reason: "time", until: execAt } });
    await fChat.hub.steerTicket({ commandId: "add-r", ticketId: created.id, text: "ALSO_CHECK_REFERENCES" });
    expect(fChat.requests).toHaveLength(0);
    const before = (await fChat.snap()).tickets[created.id]!;
    await waitFor(async () => (await fChat.hub.harness.commit((tx) => tx.task(before.activeTaskId as never), ctx))?.state.status === "sleeping");
    await fChat.close();
    await fChat.reopen();
    await waitFor(async () => (await fChat.hub.listScheduledTasks())[0]?.status === "ready");
    expect(fChat.requests).toHaveLength(1);
    expect(JSON.stringify(fChat.requests[0]?.messages)).toContain("ALSO_CHECK_REFERENCES");

    const gate = Promise.withResolvers<void>();
    registerCleanup(() => gate.resolve());
    let runs = 0;
    const fRep = await openSchedHub(async () => {
      if (++runs === 1) await gate.promise;
      return reportTurn("done");
    });
    const anchor = Date.now() + 100;
    const repC = await fRep.dispatch("rep", anchor, 1);
    await waitFor(() => runs === 1);
    expect((await fRep.hub.listScheduledTasks())[0]?.schedule?.nextRunAt).toBeNull();
    await new Promise((r) => setTimeout(r, 2150));
    expect(runs).toBe(1);
    const fin = Date.now();
    gate.resolve();
    await waitFor(async () => (await fRep.hub.listScheduledTasks())[0]?.schedule?.nextRunAt != null);
    const nextS = (await fRep.hub.listScheduledTasks())[0]!;
    expect(nextS.schedule!.nextRunAt!).toBeGreaterThan(fin);
    expect((nextS.schedule!.nextRunAt! - anchor) % 1000).toBe(0);
    await waitFor(() => runs === 2);
    await fRep.hub.stopScheduledTask(repC.id);
    expect((await fRep.hub.listScheduledTasks())[0]).toMatchObject({ status: "stopped", schedule: { nextRunAt: null } });

    const fM = await openSchedHub(undefined, undefined, true);
    const base = { commandId: "inv", title: "i", goal: "g", scope: "s" };
    const nowIso = new Date().toISOString();
    for (const bad of [
      { executeAt: "not-a-date" }, { executeAt: "2026-11-16T09:00:00" }, { executeAt: "2026-99-99T00:00:00Z" },
      { repeatEverySeconds: 60 }, { executeAt: nowIso, repeatEverySeconds: 0 },
      { executeAt: nowIso, repeatEverySeconds: -1 }, { executeAt: nowIso, repeatEverySeconds: 0.5 },
      { executeAt: nowIso, repeatEverySeconds: Number.MAX_SAFE_INTEGER },
    ]) await expect(fM.hub.dispatchTicket({ ...base, ...bad })).rejects.toMatchObject({ status: 400, code: "invalid_schedule" });

    const ht = await fM.dispatch("http", Date.now() + 60_000, 60);
    const api = fM.api!;
    expect([
      (await api.get("/api/scheduled-tasks", { token: null })).status,
      (await api.post(`/api/scheduled-tasks/${ht.id}/stop`, undefined, { token: null })).status,
      (await api.del(`/api/scheduled-tasks/${ht.id}`, undefined, { token: null })).status,
    ]).toEqual([401, 401, 401]);
    expect((await api.get<any>("/api/scheduled-tasks")).data.tasks).toEqual([expect.objectContaining({ id: ht.id })]);
    for (let i = 0; i < 2; i++) expect((await api.post<any>(`/api/scheduled-tasks/${ht.id}/stop`)).data.task.status).toBe("stopped");
    for (let i = 0; i < 2; i++) expect((await api.del(`/api/scheduled-tasks/${ht.id}`)).status).toBe(200);
    expect((await api.get<any>("/api/scheduled-tasks")).data).toEqual({ tasks: [] });
    expect([
      (await api.post(`/api/scheduled-tasks/${ht.id}/stop`)).status,
      (await api.del("/api/scheduled-tasks/missing")).status,
      (await api.post("/api/scheduled-tasks", {})).status,
    ]).toEqual([404, 404, 404]);

    const due = Date.now() + 900;
    const [stopped, deleted] = [await fM.dispatch("sk", due, 1), await fM.dispatch("dh", due, 1)];
    await fM.hub.stopScheduledTask(stopped.id);
    const ep = (await fM.snap()).tickets[stopped.id]!.runEpoch;
    await fM.hub.stopScheduledTask(stopped.id);
    expect((await fM.snap()).tickets[stopped.id]!.runEpoch).toBe(ep);
    await fM.hub.deleteScheduledTask(deleted.id);
    expect((await fM.hub.listScheduledTasks()).map((i) => i.id)).toEqual([stopped.id]);
    await fM.close();
    await fM.reopen();
    await new Promise((r) => setTimeout(r, Math.max(0, due - Date.now()) + 150));
    expect(fM.requests).toHaveLength(0);
    expect((await fM.snap()).tickets[deleted.id]).toMatchObject({ status: "stopped", schedule: { nextRunAt: null, deletedAt: expect.any(Number) } });

    const doneO = await fM.dispatch("do", Date.now() + 50);
    await waitFor(async () => (await fM.hub.listScheduledTasks()).find((t) => t.id === doneO.id)?.status === "ready");
    await fM.hub.deleteScheduledTask(doneO.id);
    expect((await fM.snap()).tickets[doneO.id]).toMatchObject({ status: "ready", latestReport: { state: "ready", summary: "完成" }, schedule: { deletedAt: expect.any(Number) } });

    const fOff = await openSchedHub();
    const offC = await fOff.dispatch("off", Date.now() + 180);
    const origD = fOff.hub.envManager.getEnvDescriptor.bind(fOff.hub.envManager);
    const offSpy = vi.spyOn(fOff.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const v = origD(id);
      return v ? { ...v, online: false } : v;
    });
    await waitFor(async () => (await fOff.hub.listScheduledTasks())[0]?.waiting?.reason === "env");
    expect(fOff.requests).toHaveLength(0);
    offSpy.mockRestore();
    await fOff.close();
    await fOff.reopen();
    await waitFor(async () => (await fOff.hub.listScheduledTasks())[0]?.status === "ready");
    expect((await fOff.hub.listScheduledTasks())[0]?.envId).toBe(offC.envId);
  });

  it.each(["report", "wait"] as const)("relays scheduled question once after kulo_%s and fences repeat deletion", async (mode) => {
    const q = "是否授权？";
    const f = await openSchedHub(() => (
      mode === "report"
        ? toolTurn("kulo_report", { state: "blocked", summary: "授权", question: q })
        : toolTurn("kulo_wait", { reason: "user", detail: q })
    ));
    const card = await f.dispatch(`q-${mode}`, Date.now() + 50, 1);
    const expR = mode === "report" ? "coordinator" : "user";
    await waitFor(async () => (await f.hub.listScheduledTasks())[0]?.waiting?.reason === expR);
    await waitFor(async () => (await f.hub.rootConversation.context(ctx)).entries.filter(WorkerRelayEntry.is).length === 1);
    await f.hub.rootConversation.waitForIdle(ctx);
    expect((await f.hub.rootConversation.context(ctx)).entries.filter(WorkerRelayEntry.is)[0]?.data).toMatchObject({ ticketId: card.id, state: "blocked", question: q });
    expect((await f.hub.listScheduledTasks())[0]).toMatchObject({ status: "waiting", waiting: { reason: expR, detail: q }, schedule: { nextRunAt: null } });

    if (mode === "report") {
      const gate = Promise.withResolvers<void>();
      registerCleanup(() => gate.resolve());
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
      expect(await fD.hub.listScheduledTasks()).toEqual([]);
      expect((await fD.snap()).tickets[dc.id]?.schedule?.nextRunAt).toBeNull();
      await fD.close();
      await fD.reopen();
      expect(fD.requests).toHaveLength(1);
    }
  });
});
