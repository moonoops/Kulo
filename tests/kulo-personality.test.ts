import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantEntry, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type {
  IdentityRead, IdentitySaved, PersonalitySettings, PersonalitySnapshot,
  RecentWorkSnapshot, TicketRecord, UsageStatsView,
} from "@kulo/protocol";
import { KuloStateDoc } from "@kulo/hub";
import { KuloIdentityFiles } from "../packages/hub/src/identity-files.js";
import { KuloPersonality, PersonalityDoc, nextRelationshipRun } from "../packages/hub/src/personality.js";
import { collectContextTools, createHubFixture, reportTurn, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const BG = BACKGROUND_CONTEXT;
const DAY = 86_400_000;
const RETRY = 15 * 60_000;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type ReviewResult = { content: string | null; summary?: string; defer?: boolean };

async function unitFx(opts: {
  dir?: string;
  dbPath?: string;
  now?: number;
  content?: string;
  due?: boolean;
  canReview?: () => Promise<boolean>;
  review?: (i: { current: string; updates: string; signal: AbortSignal }) => Promise<ReviewResult>;
  noCollect?: boolean;
} = {}) {
  const dir = opts.dir ?? useTempDir("kulo-pers-");
  const storage = opts.dbPath ? await openNodeSqliteStorage(opts.dbPath) : new MemoryStorage();
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BG);
  registerCleanup(() => harness.close(BG));
  const files = new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }));
  let now = opts.now ?? Date.parse("2026-11-16T00:00:00Z");
  let input = opts.content ?? "用户明确说明：希望称呼为阿卡。";
  let reviews = 0;
  const cursors: number[] = [];
  const make = () => {
    const p = new KuloPersonality({
      harness, identityFiles: files, now: () => now,
      canReviewRelationship: opts.canReview,
      collectRelationshipInput: async (since) => {
        if (opts.noCollect) throw new Error("no collect");
        cursors.push(since);
        return { cursor: now, content: input };
      },
      reviewRelationship: async (req) => {
        reviews++;
        return opts.review?.(req) ?? { content: "# 协作关系\n称呼：阿卡。", summary: "更新" };
      },
    });
    registerCleanup(() => p.close());
    return p;
  };
  const p = make();
  const enable = async (over?: Partial<PersonalitySettings["relationshipUpdate"]>) => {
    const s = await p.snapshot();
    const ru = { ...s.settings.relationshipUpdate, enabled: true, ...over };
    return p.updateSettings(s.revision, { ...s.settings, relationshipUpdate: ru });
  };
  const doc = () => harness.snapshot(PersonalityDoc, BG);
  const rel = () => files.read("relationship.md");
  const patchDoc = (fn: (st: PersonalityDoc) => void) =>
    harness.commit(async (tx) => fn(await tx.doc(PersonalityDoc)), BG);
  const setPending = async (id: string, rev: number, content = "# 协作关系\n恢复。", bump = false) => {
    const expected = (await rel()).version;
    await patchDoc((st) => {
      if (bump) st.revision++;
      st.pendingUpdate = { id, expected, content, summary: "恢复", cursor: now, checkedAt: now, settingsRevision: rev };
    });
    return expected;
  };
  let enabled: PersonalitySnapshot | undefined;
  if (opts.due) {
    enabled = await enable();
    now = enabled.relationshipStatus.nextRunAt!;
  }
  return {
    p, files, harness, dir, enable, make, cursors, doc, rel, patchDoc, setPending, enabled,
    reviews: () => reviews, now: () => now,
    setNow: (v: number) => {
      now = v;
    },
    setInput: (v: string) => {
      input = v;
    },
  };
}

async function httpFx(opts: {
  localEnv?: boolean;
  reply?: (ctx: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>>;
} = {}) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
  const reqs: TranscriptContext[] = [];
  const f = await createHubFixture({
    http: true, prefix: "kulo-ph-", modelId: "pers-main", enableLocalEnv: opts.localEnv !== false,
    respond: async (ctx) => {
      reqs.push(JSON.parse(JSON.stringify(ctx)) as TranscriptContext);
      return (await opts.reply?.(ctx)) ?? textTurn("已收到。");
    },
  });
  return { ...f, api: f.api!, reqs };
}

describe("KuloPersonality unit & durability", () => {
  it("validates files, presets, backups, concurrent proposal race & corrupt/oversized files", async () => {
    const f = await unitFx();
    await f.p.checkRelationship();
    expect(f.reviews()).toBe(0);
    for (const d of [1.5, 366]) await expect(f.enable({ intervalDays: d })).rejects.toMatchObject({ status: 400 });

    expect((await f.files.list()).files.map((e) => e.file)).toEqual(["identity-agreement.md", "relationship.md"]);
    for (const rm of ["identity.md", "principles.md", "focus.md"]) {
      await expect(f.files.read(rm)).rejects.toMatchObject({ status: 400 });
    }
    const id0 = await f.p.readIdentity();
    expect([id0.file, id0.exists, id0.content.includes("Identity Agreement")]).toEqual(["identity-agreement.md", false, true]);
    const s1 = await f.files.save({ file: id0.file, expected: id0.version, content: "新身份。", summary: "s", dualSignConfirmed: true });
    expect((await f.p.context()).identityAgreement).toBe("新身份。");
    const s2 = await f.files.save({ file: id0.file, expected: s1.version, content: "第二版。", summary: "s2", dualSignConfirmed: true });
    expect((await f.files.readBackup(id0.file, s2.backupId)).content).toBe("新身份。");
    await f.files.rollback({ file: id0.file, expected: s2.version, backupId: s2.backupId, summary: "r", dualSignConfirmed: true });
    expect((await f.p.context()).identityAgreement).toBe("新身份。");

    const p1 = await f.p.proposeIdentity("# P1", "m1");
    await expect(f.p.dismissIdentityProposal("stale")).rejects.toMatchObject({ status: 409 });
    await f.files.save({ file: "identity-agreement.md", expected: p1.expected, content: p1.content, summary: p1.summary, dualSignConfirmed: true });
    expect([(await f.p.snapshot()).identityProposal, (await f.doc())?.identityProposal]).toEqual([null, null]);

    const acc = await f.p.proposeIdentity("# P2", "m2");
    await f.files.save({ file: "identity-agreement.md", expected: acc.expected, content: acc.content, summary: acc.summary, dualSignConfirmed: true });
    const origRead = f.files.read.bind(f.files);
    const paused = deferred();
    const resume = deferred();
    let once = true;
    f.files.read = async (file) => {
      const v = await origRead(file);
      if (file === "identity-agreement.md" && once) {
        once = false;
        paused.resolve();
        await resume.promise;
      }
      return v;
    };
    const refreshing = f.p.snapshot();
    await paused.promise;
    const newer = await f.p.proposeIdentity("# P3", "m3");
    resume.resolve();
    expect((await refreshing).identityProposal).toEqual(newer);

    const bDir = useTempDir("kulo-id-bad-");
    const bFiles = new KuloIdentityFiles(() => ({ directory: bDir, directoryRevision: 1 }));
    fs.writeFileSync(path.join(bDir, "identity-agreement.md"), Buffer.from([0xff]));
    await expect(bFiles.read("identity-agreement.md")).rejects.toMatchObject({ status: 503 });
    fs.writeFileSync(path.join(bDir, "identity-agreement.md"), "a".repeat(65_537));
    await expect(bFiles.read("identity-agreement.md")).rejects.toMatchObject({ status: 413 });
    const relVer = (await f.rel()).version;
    await expect(f.files.saveRelationship({ content: "x".repeat(65_537), expected: relVer, summary: "big" })).rejects.toMatchObject({ status: 413 });
  });

  it("handles missed schedule, close/readiness/mid-review races, defer, empty/unchanged & errors", async () => {
    const m = await unitFx({ due: true });
    m.setNow(m.now() + 5 * DAY);
    const res = await m.p.checkRelationship();
    expect([res.relationshipStatus.lastResult, res.relationshipStatus.nextRunAt! > m.now()]).toEqual(["updated", true]);
    expect((await m.rel()).content).toContain("阿卡");
    const m2 = m.make();
    expect((await m2.snapshot()).relationshipStatus).toEqual(res.relationshipStatus);
    await m2.checkRelationship();
    expect(m.reviews()).toBe(1);

    const cStart = deferred();
    const cGate = deferred<boolean>();
    const cl = await unitFx({
      due: true,
      canReview: async () => {
        cStart.resolve();
        return cGate.promise;
      },
    });
    const clJob = cl.p.checkRelationship();
    await cStart.promise;
    const closing = cl.p.close();
    cGate.resolve(true);
    await closing;
    const clRes = await clJob;
    expect([clRes.relationshipStatus.lastCheckedAt, clRes.relationshipStatus.nextRunAt, cl.reviews()]).toEqual([null, cl.now(), 0]);

    let tries = 0;
    const df = await unitFx({
      due: true,
      review: async () => (++tries === 1 ? { defer: true, content: null, summary: "稍后" } : { content: "# 协作关系\n完成。", summary: "ok" }),
    });
    const post = await df.p.checkRelationship();
    const due = df.now();
    expect([post.relationshipStatus.nextRunAt, (await df.doc())?.sourceCursor, (await df.rel()).exists]).toEqual([due + RETRY, 0, false]);
    df.setNow(due + 14 * 60_000);
    await df.p.checkRelationship();
    expect(df.reviews()).toBe(1);
    df.setNow(post.relationshipStatus.nextRunAt!);
    expect((await df.p.checkRelationship()).relationshipStatus.lastResult).toBe("updated");
    expect([df.cursors, (await df.doc())?.sourceCursor]).toEqual([[0, 0], df.now()]);

    for (const kind of ["busy", "user-edit", "disable"] as const) {
      let ready = true;
      const st = deferred();
      const done = deferred<ReviewResult>();
      const f = await unitFx({
        due: true, canReview: async () => ready,
        review: async () => {
          st.resolve();
          return done.promise;
        },
      });
      const job = f.p.checkRelationship();
      await st.promise;
      if (kind === "busy") ready = false;
      else if (kind === "user-edit") {
        await f.p.saveRelationship({ expected: (await f.rel()).version, content: "称呼小李。", summary: "u" });
      } else {
        const cur = f.enabled!;
        await f.p.updateSettings(cur.revision, {
          ...cur.settings,
          relationshipUpdate: { ...cur.settings.relationshipUpdate, enabled: false },
        });
      }
      done.resolve({ content: "旧结论", summary: "s" });
      const out = await job;
      if (kind === "busy") {
        expect([out.relationshipStatus.nextRunAt, (await f.rel()).exists, (await f.doc())?.pendingUpdate])
          .toEqual([f.now() + RETRY, false, null]);
      } else if (kind === "user-edit") {
        const st = out.relationshipStatus;
        expect([st.lastResult, st.lastError?.includes("用户已修改"), (await f.rel()).content.includes("小李"), (await f.doc())?.sourceCursor])
          .toEqual(["skipped", true, true, 0]);
      } else {
        expect([(await f.rel()).exists, (await f.p.snapshot()).relationshipStatus.nextRunAt]).toEqual([false, null]);
      }
    }

    let rcReady = true;
    const rc = await unitFx({ due: true, canReview: async () => rcReady });
    const rcOrig = rc.files.read.bind(rc.files);
    let reads = 0;
    rc.files.read = async (file) => {
      const cur = await rcOrig(file);
      if (file === "relationship.md" && ++reads === 2) rcReady = false;
      return cur;
    };
    expect((await rc.p.checkRelationship()).relationshipStatus.nextRunAt).toBe(rc.now() + RETRY);
    expect([(await rcOrig("relationship.md")).exists, rc.reviews()]).toEqual([false, 1]);

    const eu = await unitFx({ due: true, content: "", review: async () => ({ content: null }) });
    const euVer = (await eu.rel()).version;
    const emp = await eu.p.checkRelationship();
    expect([emp.relationshipStatus.lastResult, eu.reviews()]).toEqual(["skipped", 0]);
    eu.setInput("无变化。");
    eu.setNow(emp.relationshipStatus.nextRunAt!);
    const unc = await eu.p.checkRelationship();
    expect([unc.relationshipStatus.lastResult, unc.relationshipStatus.lastUpdatedAt, eu.reviews()]).toEqual(["unchanged", null, 1]);
    expect((await eu.rel()).version).toEqual(euVer);

    const er = await unitFx({
      due: true,
      review: async () => {
        throw new Error("当前主模型不可用。");
      },
    });
    const erRes = await er.p.checkRelationship();
    expect(erRes.relationshipStatus).toMatchObject({ lastResult: "error", lastError: "当前主模型不可用。", nextRunAt: er.now() + DAY });
    expect([(await er.rel()).exists, (await er.doc())?.sourceCursor]).toEqual([false, 0]);
  });

  it("recovers pending decisions across SQLite reopen & migrates legacy fixed-clock schedules", async () => {
    let ready = false;
    const pr = await unitFx({ canReview: async () => ready });
    const prEn = await pr.enable();
    await pr.setPending("fut", prEn.revision);
    const pr2 = pr.make();
    await pr2.checkRelationship();
    expect((await pr.rel()).exists).toBe(false);
    ready = true;
    expect([(await pr2.checkRelationship()).relationshipStatus.lastResult, pr.reviews()]).toEqual(["updated", 0]);

    const tg = await unitFx({ due: true });
    await tg.setPending("tog", tg.enabled!.revision);
    const ch = await tg.p.updateSettings(tg.enabled!.revision, { ...tg.enabled!.settings, recentWorkEnabled: false });
    expect([(await tg.doc())?.pendingUpdate, ch.relationshipStatus.nextRunAt]).toEqual([null, tg.now()]);
    expect((await tg.make().checkRelationship()).relationshipStatus.lastResult).toBe("updated");

    const sr = await unitFx({ due: true });
    await sr.setPending("stale", sr.enabled!.revision, "过期", true);
    await sr.p.checkRelationship();
    expect((await sr.doc())?.pendingUpdate).toBeNull();
    expect((await sr.p.checkRelationship()).relationshipStatus.lastResult).toBe("updated");

    const fc = await unitFx({ due: true });
    const ver = await fc.setPending("pre", fc.enabled!.revision, "# 协作关系\n已完成。");
    await fc.files.saveRelationship({ content: "# 协作关系\n已完成。", expected: ver, summary: "w" });
    const bVer = (await fc.rel()).version;
    expect([(await fc.p.checkRelationship()).relationshipStatus.lastResult, fc.reviews(), (await fc.doc())?.pendingUpdate]).toEqual(["updated", 0, null]);
    expect((await fc.rel()).version).toEqual(bVer);

    const sqlDir = useTempDir("kulo-psql-");
    const dbPath = path.join(sqlDir, "state.sqlite");
    const idDir = path.join(sqlDir, "id");
    fs.mkdirSync(idDir);
    const f1 = await unitFx({ dir: idDir, dbPath, due: true });
    await f1.setPending("sql", f1.enabled!.revision, "# 协作关系\n已完成主模型回顾。");
    const dueNow = f1.now();
    await f1.p.close();
    await f1.harness.close(BG);
    const f2 = await unitFx({
      dir: idDir, dbPath, now: dueNow, noCollect: true,
      review: async () => {
        throw new Error("no review");
      },
    });
    expect((await f2.p.checkRelationship()).relationshipStatus.lastResult).toBe("updated");
    expect((await f2.rel()).content).toContain("已完成主模型回顾");
    expect((await f2.doc())?.sourceCursor).toBe(dueNow);

    const t0 = Date.parse("2026-03-07T12:34:56Z");
    expect([nextRelationshipRun(t0, { enabled: true, intervalDays: 1 }), nextRelationshipRun(t0, { enabled: true, intervalDays: 3 })]).toEqual([t0 + DAY, t0 + 3 * DAY]);

    const lg = await unitFx();
    const lgEn = await lg.enable();
    const setLegacy = (nextRunAt: number, lastCheckedAt: number | null = null, time = "03:00") =>
      lg.patchDoc((st) => {
        Object.assign(st.settings.relationshipUpdate, { time, timeZone: "Asia/Shanghai" });
        st.relationshipStatus.lastCheckedAt = lastCheckedAt;
        st.relationshipStatus.nextRunAt = nextRunAt;
      });
    const chk = lg.now() - 4 * 3_600_000;
    await setLegacy(lg.now() + 23 * 3_600_000, chk);
    const mig = await lg.p.snapshot();
    const stDoc = (await lg.doc())!;
    expect([mig.revision, mig.relationshipStatus.nextRunAt]).toEqual([lgEn.revision + 1, chk + DAY]);
    expect([Object.hasOwn(stDoc.settings.relationshipUpdate, "time"), Object.hasOwn(stDoc.settings.relationshipUpdate, "timeZone")]).toEqual([false, false]);
    expect((await lg.p.snapshot()).revision).toBe(mig.revision);
    await setLegacy(lg.now() - 60_000, null, "bad");
    expect((await lg.p.snapshot()).relationshipStatus.nextRunAt).toBe(lg.now() - 60_000);
    await setLegacy(lg.now() + 60_000, null);
    expect((await lg.p.snapshot()).relationshipStatus.nextRunAt).toBe(lg.now() + DAY);
  });
});

describe("personality HTTP, main-model review, tool boundary & usage", () => {
  it("exposes settings CAS, proposals, relationship routes, recent-work & usage stats", async () => {
    const proposed = "# 身份约定\n自然直接。";
    const f = await httpFx({
      reply: (ctx) => {
        if (ctx.messages.some((m) => m.role === "toolResult" && m.toolName === "kulo_identity_propose")) return textTurn("请审阅。");
        if (!collectContextTools(ctx).has("kulo_identity_propose")) return toolTurn("tool_search", { query: "kulo_identity_propose", limit: 3 });
        return toolTurn("kulo_identity_propose", { content: proposed, summary: "调整表达" });
      },
    });
    const get = <T>(p: string, tok?: string | null) =>
      f.api.get<T>(`/api/personality${p}`, tok === undefined ? {} : { token: tok });
    const post = <T>(p: string, body?: unknown) => f.api.post<T>(`/api/personality${p}`, body);

    for (const u of [
      { provider: "provider-a", input: 10, cacheRead: 60, cacheWrite: 30, output: 5 },
      { provider: "provider-b", input: 20, cacheRead: 10, cacheWrite: 70, output: 2 },
    ]) {
      const total = u.input + u.cacheRead + u.cacheWrite + u.output;
      const msg = {
        ...textTurn("样本"), provider: u.provider, model: "same-model-name", timestamp: Date.now(),
        usage: { ...u, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      await (await f.hub.rootConversation.submit({ type: "write", entry: { kind: AssistantEntry.kind, model: [msg] } }, BG)).wait(BG);
    }
    const usage = (await f.api.get<UsageStatsView>("/api/usage?range=today")).data;
    expect(usage).toMatchObject({ totalTokens: 207, turns: 2 });
    expect(usage.cacheHitRate).toBeCloseTo(0.35);
    expect(usage.models.find((m) => m.provider === "provider-a")).toMatchObject({ inputTokens: 100, cacheHitRate: 0.6, totalTokens: 105 });
    expect(usage.models.find((m) => m.provider === "provider-b")).toMatchObject({ inputTokens: 100, cacheHitRate: 0.1, totalTokens: 102 });

    expect((await get("", null)).status).toBe(401);
    const init = (await get<PersonalitySnapshot>("")).data;
    expect(init.settings).toMatchObject({ relationshipUpdate: { enabled: false, intervalDays: 1 }, recentWorkEnabled: true });
    expect((await post("/settings", { expectedRevision: init.revision, ...init.settings, relationshipUpdate: { enabled: true, intervalDays: 0 } })).status).toBe(400);
    const ch = await post<PersonalitySnapshot>("/settings", { expectedRevision: init.revision, ...init.settings, relationshipUpdate: { enabled: true, intervalDays: 1 } });
    expect([ch.status, typeof ch.data.relationshipStatus.nextRunAt]).toEqual([200, "number"]);
    expect((await post("/settings", { expectedRevision: init.revision, ...init.settings })).status).toBe(409);

    const id0 = (await get<IdentityRead>("/identity")).data;
    await f.hub.sendUserMessage("提出身份调整建议。");
    await f.hub.rootConversation.waitForIdle(BG);
    const pend = (await get<PersonalitySnapshot>("")).data.identityProposal!;
    expect(pend).toMatchObject({ content: proposed, summary: "调整表达", expected: id0.version });
    expect(fs.existsSync(path.join(f.identityDir, "identity-agreement.md"))).toBe(false);
    const pay = { file: "identity-agreement.md", content: pend.content, expected: pend.expected, summary: pend.summary };
    expect((await f.api.post("/api/identity/save", pay)).status).toBe(400);
    const saved = await f.api.post<IdentitySaved>("/api/identity/save", { ...pay, dualSignConfirmed: true });
    expect([saved.status, Boolean(saved.data.backupId), (await get<IdentityRead>("/identity")).data.content]).toEqual([200, true, proposed]);
    expect((await f.api.post("/api/identity/save", { ...pay, content: "过期", dualSignConfirmed: true })).status).toBe(409);
    expect((await post("/identity/dismiss", { id: pend.id })).status).toBe(200);
    expect((await get<PersonalitySnapshot>("")).data.identityProposal).toBeNull();

    const rel0 = (await f.api.get<IdentityRead>("/api/identity/file?file=relationship.md")).data;
    expect((await post("/relationship", { file: "identity-agreement.md", expected: id0.version, content: "bad", summary: "s" })).status).toBe(400);
    const r1 = (await post<IdentitySaved>("/relationship", { expected: rel0.version, content: "称呼：小李。", summary: "s1" })).data;
    const r2 = (await post<IdentitySaved>("/relationship", { expected: r1.version, content: "称呼：阿李。", summary: "s2" })).data;
    expect((await post("/relationship/rollback", { file: "identity-agreement.md", expected: r2.version, backupId: r2.backupId, summary: "b" })).status).toBe(400);
    expect((await post("/relationship/rollback", { expected: r2.version, backupId: r2.backupId, summary: "ok" })).status).toBe(200);
    expect((await f.api.get<IdentityRead>("/api/identity/file?file=relationship.md")).data.content).toBe("称呼：小李。");
    expect((await post("/relationship", { expected: rel0.version, content: "旧", summary: "s" })).status).toBe(409);

    const rw0 = (await get<RecentWorkSnapshot>("/recent-work")).data;
    const histSpy = vi.spyOn(f.hub.harness, "conversation");
    expect((await post<RecentWorkSnapshot>("/recent-work/refresh", {})).data).toEqual(rw0);
    await f.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets.t1 = {
        id: "t1", commandId: "t1", title: "页", goal: "g", scope: "s", status: "waiting", role: "checker",
        envId: "local", workspaceDir: "/p", workerConversationId: 200, runEpoch: 1, createdAt: 1, updatedAt: 1,
        waiting: { reason: "user", since: 1, detail: "请确认页面内容" },
      } satisfies TicketRecord;
    }, BG);
    const rw1 = (await get<RecentWorkSnapshot>("/recent-work")).data;
    expect([rw1.revision !== rw0.revision, rw1.content.includes("请确认页面内容"), rw1.content.length <= 1200]).toEqual([true, true, true]);
    expect(histSpy).not.toHaveBeenCalled();
    histSpy.mockRestore();

    const curS = (await get<PersonalitySnapshot>("")).data;
    await post("/settings", { expectedRevision: curS.revision, ...curS.settings, recentWorkEnabled: false });
    expect((await get<RecentWorkSnapshot>("/recent-work")).data).toMatchObject({ enabled: false, content: "" });
  });

  it("isolates personality tools from Workers and drives tool-free/deferred/late reviews", async () => {
    const f = await httpFx({
      localEnv: true,
      reply: (ctx) => {
        if (collectContextTools(ctx).has("kulo_dispatch")) {
          return ctx.messages.some((m) => m.role === "toolResult")
            ? textTurn("已安排。")
            : toolTurn("kulo_dispatch", { command_id: "p-wc", title: "边界", goal: "汇报", scope: "只读" });
        }
        return reportTurn("完成");
      },
    });
    await f.hub.sendUserMessage("检查 Worker 边界。");
    await waitFor(async () => (await f.hub.getBoardSnapshot()).tickets[0]?.status === "ready");
    const wrkReq = f.reqs.find((r) => collectContextTools(r).has("kulo_report"))!;
    expect((await f.hub.rootConversation.agent(BG)).deferred.map((t) => t.name))
      .toEqual(expect.arrayContaining(["kulo_identity_propose", "kulo_relationship_update"]));
    const st = (await f.hub.harness.snapshot(KuloStateDoc, BG))!;
    const wConv = (await f.hub.harness.conversation(Object.values(st.tickets)[0]!.workerConversationId as never, BG))!;
    const wCall = (await wConv.agent(BG)).callable.map((t) => t.name);
    for (const n of ["kulo_identity_propose", "kulo_relationship_update", "kulo_identity_read"]) {
      expect([collectContextTools(wrkReq).has(n), wCall.includes(n)]).toEqual([false, false]);
    }
    expect(JSON.stringify(wrkReq)).not.toContain("kulo_relationship");

    const gate = deferred();
    const reviews: TranscriptContext[] = [];
    let holdChat = true;
    let mode: "defer" | "update" | "unchanged" = "defer";
    const r = await httpFx({
      reply: async (ctx) => {
        if (JSON.stringify(ctx.messages).includes("You maintain Kulo's Working Relationship file")) {
          reviews.push(JSON.parse(JSON.stringify(ctx)) as TranscriptContext);
          const body = mode === "defer"
            ? { defer: true, content: null, summary: "稍后" }
            : mode === "update"
              ? { content: "# 协作关系\n用户要求称呼小陈。", summary: "称呼" }
              : { content: null, summary: "无变化" };
          return textTurn(JSON.stringify(body));
        }
        if (holdChat) await gate.promise;
        return textTurn("明白。");
      },
    });
    const empty = await r.hub.personality.checkRelationship({ force: true });
    expect([empty.relationshipStatus.lastResult, r.reqs.length]).toEqual(["skipped", 0]);
    try {
      await r.hub.sendUserMessage("以后请称呼我小陈 EVIDENCE_FOR_LATER。");
      await waitFor(() => r.reqs.length === 1);
      const busy = await r.hub.personality.checkRelationship({ force: true });
      expect([busy.relationshipStatus.lastCheckedAt, reviews.length]).toEqual([empty.relationshipStatus.lastCheckedAt, 0]);
      holdChat = false;
      gate.resolve();
      await r.hub.rootConversation.waitForIdle(BG);
    } finally {
      gate.resolve();
    }

    await r.hub.personality.checkRelationship({ force: true });
    expect([reviews.length, [...collectContextTools(reviews[0]!)]]).toEqual([1, []]);
    const uPrompt = JSON.stringify(reviews[0]!.messages.find((m) => m.role === "user"));
    for (const tok of ["currentActivity", "foregroundBusy", "No active or recent tickets in scope"]) expect(uPrompt).toContain(tok);

    mode = "update";
    const upd = await r.hub.personality.checkRelationship({ force: true });
    expect([upd.relationshipStatus.lastResult, JSON.stringify(reviews[1]).includes("EVIDENCE_FOR_LATER")]).toEqual(["updated", true]);
    expect((await r.api.get<IdentityRead>("/api/identity/file?file=relationship.md")).data.content).toContain("小陈");
    expect((await r.hub.personality.checkRelationship({ force: true })).relationshipStatus.lastResult).toBe("skipped");

    mode = "unchanged";
    const late = { ...textTurn("LATE_ASSISTANT_EVIDENCE"), timestamp: upd.relationshipStatus.lastCheckedAt! - 60_000 };
    await (await r.hub.rootConversation.submit({ type: "write", entry: { kind: AssistantEntry.kind, model: [late] } }, BG)).wait(BG);
    expect((await r.hub.personality.checkRelationship({ force: true })).relationshipStatus.lastResult).toBe("unchanged");
    expect(JSON.stringify(reviews[2])).toContain("LATE_ASSISTANT_EVIDENCE");
    expect((await r.hub.personality.checkRelationship({ force: true })).relationshipStatus.lastResult).toBe("skipped");
  });
});
