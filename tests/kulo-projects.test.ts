import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  Harness, ROOT_CONVERSATION_ID, ToolResultEntry, createRegistry,
  type Conversation, type ConversationId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { KuloHub } from "@kulo/hub";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import type {
  ProjectDirectoryGrant, ProjectDirectoryListing, ProjectRecord, ProjectView, TicketRecord, TopicSummary,
} from "@kulo/protocol";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { KuloProjects, KuloProjectsDoc, type KuloProjectsState, type ProjectEnvManager } from "../packages/hub/src/projects.js";
import { memoryScopedHistory, nativeMemoryScope } from "../packages/hub/src/native-memory-scope.js";
import { buildRecentWorkSnapshot, RECENT_WORK_LIMIT, RECENT_WORK_TICKET_LIMIT } from "../packages/hub/src/task-boards.js";
import { ensureDefaultRootTopic, type KuloDurableState } from "../packages/hub/src/state.js";
import { injectEventToolsInTx } from "../packages/hub/src/tool-surface.js";
import { createProjectToolsExtension, type ProjectController } from "../packages/hub/src/tools-capability-setup.js";
import {
  allToolResults, createHubFixture, createScriptedModels, sendAndWait, textTurn, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { connectHubWs, startEnvAgent } from "./helpers/net-ws-harness.js";
import { createDeferred, registerCleanup, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const j = path.join;
const rd = (p: string) => fs.readFileSync(p, "utf8");
const NODE_TOK = "project-http-env-test-token";
const API_P = "/api/projects";
const ERR_RUN = "project_tasks_running";
const M_PT = { provider: "pt", modelId: "m" };
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const oc = (b: Record<string, unknown>) => expect.objectContaining(b);
const arrC = (a: unknown[]) => expect.arrayContaining(a);
const strC = (s: string) => expect.stringContaining(s);
const has = (a: unknown, b: unknown) => expect(a).toContain(b);
const noHas = (a: unknown, b: unknown) => expect(a).not.toContain(b);
const rejT = (p: Promise<unknown>, re: RegExp | string) => expect(p).rejects.toThrow(re);
const rejB = (p: Promise<unknown>, err: unknown) => expect(p).rejects.toBe(err);
const le = (n: number, max: number) => expect(n).toBeLessThanOrEqual(max);
const failCode = (p: Promise<unknown>, code: string, extra: Record<string, unknown> = {}) =>
  expect(p).rejects.toMatchObject({ code, ...extra });
const chk = (txt: string, inc: string[], no: string[] = []) => {
  for (const s of inc) has(txt, s);
  for (const s of no) noHas(txt, s);
};

afterEach(() => vi.restoreAllMocks());

function mockLocalOffline(hub: KuloHub) {
  const desc = hub.envManager.getEnvDescriptor.bind(hub.envManager);
  return vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
    const v = desc(id);
    return v && id === "local" ? { ...v, online: false } : v;
  });
}

class MockProjectEnv implements ProjectEnvManager {
  online = true;
  capabilities = ["worker-isolation"];
  grants = new Map<string, ProjectDirectoryGrant>();
  auths: Array<{ deviceId: string; projectId: string; path: string; operationId: string; revision?: number }> = [];
  revokes: string[] = [];
  failNext = false;
  getEnvDescriptor(id: string) {
    return id === "unknown" ? undefined : { id, name: `Dev ${id}`, online: this.online, capabilities: this.capabilities };
  }
  async listProjectDirectories(deviceId: string, dir = os.tmpdir()) {
    return { deviceId, path: dir, parentPath: path.dirname(dir), entries: [] };
  }
  async authorizeProjectDirectory(deviceId: string, inp: { projectId: string; path: string; create?: boolean; operationId: string; revision?: number }) {
    if (!this.online) throw new Error("device offline");
    this.auths.push({ deviceId, ...inp });
    if (inp.create) fs.mkdirSync(inp.path, { recursive: true });
    const ws = fs.realpathSync(inp.path);
    const st = fs.statSync(ws);
    const g: ProjectDirectoryGrant = {
      projectId: inp.projectId, workspaceDir: ws, directoryId: `${deviceId}:${st.dev}:${st.ino}`,
      revision: inp.revision ?? 1, scratchRoot: j(path.dirname(ws), "scratch"), platform: process.platform,
    };
    this.grants.set(`${deviceId}:${inp.projectId}`, g);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("transport lost");
    }
    return g;
  }
  async revokeProjectDirectory(deviceId: string, projectId: string) {
    this.revokes.push(`${deviceId}:${projectId}`);
    this.grants.delete(`${deviceId}:${projectId}`);
    return { cleanupPending: false };
  }
}

const mkT = (id: string, patch: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: id, title: `工作 ${id}`, goal: `目标 ${id}`, scope: `范围 ${id}`,
  role: "coder", status: "running", envId: "local", workspaceDir: "/project",
  workerConversationId: 100, runEpoch: 1, createdAt: 10, updatedAt: 10, ...patch,
});

async function projFx(opts: { dir?: string; env?: MockProjectEnv; stopTicket?: (id: string, reason: string) => Promise<unknown> } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-proj-");
  const env = opts.env ?? new MockProjectEnv();
  const scripted = createScriptedModels({ provider: "pt", modelId: "m" });
  const registry = createRegistry();
  let prj!: KuloProjects;
  let h!: Harness;
  const tools = createProjectToolsExtension({
    listProjects: (c, d) => prj.list(c, d), listProjectTopics: (id, c, d) => prj.listTopics(id, c, d),
    createProject: (i, c) => prj.create(i, c), patchProject: (id, p, c) => prj.patch(id, p, c),
    deleteProject: (id, i, c) => prj.remove(id, i, c), restoreProject: (id, c) => prj.restore(id, c),
    moveProjectTopic: (id, p, c) => prj.moveTopic(id, p, c), restoreProjectTopic: (id, c) => prj.restoreTopic(id, c),
    searchProjectHistory: (id, q, c) => prj.searchHistory(id, q, c),
    renameProjectTopic: async (id, title, c) => h.commit(async (tx) => Object.assign((await tx.doc(KuloStateDoc)).topics![id]!, { title }), c),
  } as ProjectController);
  registry.install(tools);
  h = await Harness.open(await openNodeSqliteStorage(j(dir, "state.sqlite")), { models: scripted.models, registry }, BG);
  registerCleanup(() => h.close(BG));
  await h.root(BG, { agent: { model: M_PT } });
  await h.commit(async (tx) => ensureDefaultRootTopic(await tx.doc(KuloStateDoc)), BG);
  const stopTicket = opts.stopTicket ?? vi.fn(async (id: string) => eq((await h.snapshot(KuloStateDoc, BG))?.tickets[id]?.status, "stopped"));
  prj = new KuloProjects({ harness: h, envManager: env, stopTicket });
  const snap = () => h.snapshot(KuloStateDoc, BG);
  const pSnap = () => h.snapshot(KuloProjectsDoc, BG);
  const view = async (id: string) => (await prj.list()).find((x) => x.id === id);
  const cState = (fn: (st: KuloDurableState) => void) => h.commit(async (tx) => fn(await tx.doc(KuloStateDoc)), BG);
  const cProj = (fn: (st: KuloProjectsState) => void) => h.commit(async (tx) => fn(await tx.doc(KuloProjectsDoc)), BG);
  const project = async (name: string, deviceId = "local") => {
    const ws = j(dir, name);
    fs.mkdirSync(ws, { recursive: true });
    return prj.create({ commandId: `c-${deviceId}-${name}`, name, deviceId, workspaceDir: ws });
  };
  const topic = async (name: string, projectId?: string) => {
    const conv = await h.createConversation({ ownership: { kind: "ownerless" }, agent: { model: M_PT } }, BG);
    const record: TopicSummary = { id: `t-${conv.id}`, conversationId: Number(conv.id), title: name, projectId: projectId ?? null, createdAt: Date.now(), updatedAt: Date.now() };
    await cState((st) => {
      st.topics![record.id] = record;
      st.conversationToTopic![String(conv.id)] = record.id;
    });
    return { record, conv };
  };
  const writeMsg = async (c: Conversation, kind: string, text: string) => {
    const role = kind === "pi.user" ? "user" : kind === "pi.system" ? "system" : "assistant";
    await (await c.submit({ type: "write", entry: { kind, model: [{ role, content: kind === "pi.user" ? text : [{ type: "text", text }] }] } }, BG)).wait(BG);
  };
  const reopen = async (over: Partial<Parameters<typeof projFx>[0]> = {}) => {
    await h.close(BG);
    return projFx({ dir, env, ...over });
  };
  return { dir, env, scripted, h, p: prj, project, topic, tools, stopTicket, snap, pSnap, view, cState, cProj, writeMsg, reopen };
}

describe("durable project registry & tool guards", () => {
  it("distinguishes unlinking a topic folder from deleting a grant and its legacy conversations", async () => {
    const { tools } = await projFx();
    const descriptions = new Map(tools.tools?.map(tool => [tool.name, tool.description]));
    expect(descriptions.get("kulo_projects")).toContain("directory grants");
    expect(descriptions.get("kulo_project_delete")).toContain("its legacy conversations");
    expect(descriptions.get("kulo_project_delete")).toContain("Never use this to unlink a folder from a topic");
    expect(descriptions.get("kulo_project_delete")).toContain("Topic settings");
    expect([...descriptions.values()].join("\n")).not.toMatch(/新建项目|删除项目|项目列表|移入项目/);
  });

  it("retires unbound API answers before handing a rebound directory to a native client", async () => {
    const { h, p, project, topic, writeMsg, dir, env } = await projFx();
    const prior = await nativeMemoryScope(h, BG);
    const a = await project("first");
    const { conv } = await topic("unbound");
    await writeMsg(conv, "pi.assistant", "private-old-directory");
    const transcript = (await conv.entries({ order: "ascending" }, 16, undefined, BG)).items;
    const replay = async () => JSON.stringify(memoryScopedHistory(transcript, [], await nativeMemoryScope(h, BG), null));
    expect(await replay()).toContain("private-old-directory");
    await project("second");
    await p.patch(a.id, { name: "renamed" });
    env.online = false;
    await failCode(p.ensureAuthorized(a.id), "project_device_offline");
    expect(await nativeMemoryScope(h, BG)).toBe(prior);
    env.online = true;
    fs.mkdirSync(j(dir, "replacement"));
    await p.patch(a.id, { workspaceDir: j(dir, "replacement") });
    expect(await replay()).not.toContain("private-old-directory");
  });

  it("deduplicates creation, recovers lost replies, blocks aliases & enforces guards", async () => {
    const f = await projFx();
    const inp = { commandId: "c1", name: "项目", deviceId: "local", workspaceDir: j(f.dir, "ex") };
    writeFile(j(inp.workspaceDir, "keep.txt"), "orig");
    const [p1, p2] = await Promise.all([f.p.create(inp), f.p.create(inp)]);
    eq([p1.id === p2.id, f.env.auths.length], [true, 1]);

    const re = await f.reopen();
    eq([(await re.p.create(inp)).id, f.env.auths.length], [p1.id, 1]);
    mo((await re.p.list())[0], { id: p1.id, scratchRoot: expect.any(String), platform: process.platform });
    await failCode(re.p.create({ ...inp, name: "other" }), "project_command_conflict", { status: 409 });

    const lost = { commandId: "lost", name: "new", deviceId: "local", workspaceDir: j(re.dir, "new"), createDirectory: true };
    re.env.failNext = true;
    await expect(re.p.create(lost)).rejects.toThrow("transport lost");
    writeFile(j(lost.workspaceDir, "keep.txt"), "survives");

    const re2 = await re.reopen();
    const created = await re2.p.create(lost);
    eq([f.env.auths.at(-2)!.projectId, f.env.auths.at(-1)!.projectId], [created.id, created.id]);
    eq(rd(j(lost.workspaceDir, "keep.txt")), "survives");

    const alias = j(re2.dir, "alias");
    fs.symlinkSync(p1.workspaceDir, alias, "dir");
    await failCode(re2.p.create({ commandId: "al", name: "al", deviceId: "local", workspaceDir: alias }), "project_directory_duplicate", { details: { projectId: p1.id } });
    eq(re2.env.revokes.length, 1);
    await re2.p.create({ commandId: "rem", name: "src", deviceId: "remote", workspaceDir: p1.workspaceDir });
    eq((await re2.p.list()).length, 3);

    const { record } = await re2.topic("conv");
    mo(await re2.p.moveTopic(record.id, p1.id), { projectId: p1.id });
    mo(await re2.p.patch(p1.id, { expectedRevision: 1, notes: "facts" }), { revision: 2, notes: "facts" });
    await re2.cState((st) => void (st.tickets.W = mkT("W", { projectId: p1.id, originTopicId: record.id, originConversationId: record.conversationId, status: "waiting" })));
    for (const [pr, code] of [
      [re2.p.moveTopic(record.id, created.id), ERR_RUN], [re2.p.moveTopic("root", p1.id), "master_topic_immutable"],
      [re2.p.get("__proto__"), "project_not_found"], [re2.p.restoreTopic("__proto__"), "topic_not_found"],
    ] as const) await failCode(pr, code);
  });

  it("handles offline delete/restore, failed rebind & cross-device cleanup recovery", async () => {
    const f = await projFx();
    const [a, b] = [await f.project("a"), await f.project("b")];
    const [live, earlier, sep] = [await f.topic("live", a.id), await f.topic("del", a.id), await f.topic("sep", b.id)];
    await f.cState((st) => {
      Object.assign(st.topics![earlier.record.id]!, { deletedAt: 12, deletionId: "ind" });
      st.tickets.OWN = mkT("OWN", { projectId: a.id, originTopicId: live.record.id, status: "waiting" });
      st.tickets.OUT = mkT("OUT", { projectId: b.id, originTopicId: live.record.id, status: "running" });
      st.tickets.OTH = mkT("OTH", { projectId: b.id, originTopicId: sep.record.id, status: "waiting" });
    });
    await failCode(f.p.remove(a.id), ERR_RUN);
    f.env.online = false;
    mo(await f.p.remove(a.id, { stopTasks: true }), { deleted: a.id, cleanupPending: true });
    eq([vi.mocked(f.stopTicket).mock.calls.length, f.env.revokes.length], [2, 0]);
    const s1 = await f.snap();
    eq([s1?.tickets.OWN?.status, s1?.tickets.OUT?.status, s1?.tickets.OTH?.status, fs.existsSync(a.workspaceDir)], ["stopped", "stopped", "waiting", true]);

    mo(await f.p.restore(a.id), { id: a.id, availability: "offline" });
    const s2 = await f.snap();
    eq([s2?.topics?.[live.record.id]?.deletedAt, s2?.topics?.[earlier.record.id]?.deletedAt], [undefined, 12]);
    f.env.online = true;
    await failCode(f.p.ensureAuthorized(a.id), "project_cleanup_pending");
    await f.p.reconcileDevice("local");
    await f.p.ensureAuthorized(a.id);
    eq((await f.p.listTopics(a.id)).map((t) => t.id), [live.record.id]);
    has((await f.p.listTopics(a.id, BG, true)).map((t) => t.id), earlier.record.id);

    const curA = await f.p.get(a.id);
    await failCode(f.p.patch(a.id, { workspaceDir: b.workspaceDir, expectedRevision: curA.revision }), "project_directory_duplicate");
    eq((await f.view(a.id))?.availability, "unavailable");
    await f.p.ensureAuthorized(a.id);
    eq((await f.view(a.id))?.availability, "ready");

    const orig = await f.project("b-orig");
    const tgt = j(f.dir, "b-tgt");
    fs.mkdirSync(tgt);
    const origCommit = f.h.commit.bind(f.h);
    let crashed = false;
    const spy = vi.spyOn(f.h, "commit").mockImplementation(async (...args) => {
      const st = await f.pSnap();
      if (!crashed && st?.projects[orig.id]?.deviceId === "remote") {
        crashed = true;
        eq(Boolean(st.cleanup[`local:${orig.id}`]), true);
        throw new Error("crash before revoke");
      }
      return origCommit(...args);
    });
    await rejT(f.p.patch(orig.id, { deviceId: "remote", workspaceDir: tgt, expectedRevision: orig.revision }), "crash before revoke");
    spy.mockRestore();

    const r2 = await f.reopen();
    await r2.p.reconcileDevice("local");
    const hasG = (id: string) => [f.env.grants.has(`local:${id}`), f.env.grants.has(`remote:${id}`)];
    eq([...hasG(orig.id), (await r2.pSnap())?.cleanup[`local:${orig.id}`]], [false, true, undefined]);

    const p3 = await r2.project("p-orig");
    const t3 = j(r2.dir, "p-tgt");
    fs.mkdirSync(t3);
    const opId = `project:bind:${p3.id}:2:2`;
    await r2.cProj((st) => void (st.bindings[p3.id] = { operationId: opId, deviceId: "remote", workspaceDir: t3, revision: 2, grantRevision: 2 }));
    await r2.env.authorizeProjectDirectory("remote", { projectId: p3.id, path: t3, operationId: opId, revision: 2 });
    r2.env.online = false;
    mo(await r2.p.remove(p3.id), { cleanupPending: true });
    const pd = await r2.pSnap();
    eq([pd?.bindings[p3.id], Boolean(pd?.cleanup[`local:${p3.id}`]), Boolean(pd?.cleanup[`remote:${p3.id}`])], [undefined, true, true]);
    r2.env.online = true;
    await r2.p.reconcileDevice("remote");
    await r2.p.reconcileDevice("local");
    eq(hasG(p3.id), [false, false]);
  });

  it("retries cancellations, avoids deadlock & preserves newer cancelId", async () => {
    const f = await projFx({ stopTicket: vi.fn(async () => Promise.reject(new Error("abort err"))) });
    const a = await f.project("a");
    const [{ record }, ord] = [await f.topic("live", a.id), await f.topic("ord")];
    await f.cState((st) => {
      st.tickets.RUN = mkT("RUN", { projectId: a.id, originTopicId: record.id });
      const o = mkT("ORD", { originTopicId: ord.record.id, status: "stopped", cleanupPending: true });
      delete o.projectId;
      st.tickets.ORD = o;
      st.topics![ord.record.id]!.deletedAt = Date.now();
    });
    await f.cProj((st) => void (st.cancellations.ORD = { reason: "会话已删除", requestedAt: Date.now() }));
    f.env.online = false;
    await rejT(f.p.remove(a.id, { stopTasks: true }), "abort err");
    await rejT(f.p.reconcileCancellations(), "abort err");

    const okAbort = vi.fn(async () => undefined);
    const r = await f.reopen({ stopTicket: okAbort });
    await r.p.reconcileDevice("local");
    eq(okAbort.mock.calls, arrC([["RUN", "目录授权已移除"], ["ORD", "会话已删除"]]));
    const n0 = okAbort.mock.calls.length;
    await r.p.reconcileCancellations();
    eq(okAbort.mock.calls.length, n0);

    let tail: Promise<unknown> = Promise.resolve();
    const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = tail.then(fn, fn);
      tail = next.then(() => undefined, () => undefined);
      return next;
    };
    const [stopWait, acquired, lockGate] = [createDeferred(), createDeferred(), createDeferred()];
    const events: string[] = [];
    const d = await projFx({
      stopTicket: async (id) => {
        stopWait.resolve();
        await withLock(async () => void events.push(`stopped:${id}`));
      },
    });
    const proj = await d.project("interleave");
    const t = await d.topic("l", proj.id);
    await d.cState((st) => {
      st.tickets.S1 = mkT("S1", {
        projectId: proj.id, originTopicId: t.record.id, status: "ready",
        workspaceStaging: { mode: "staged", stagedDiff: { hasChanges: true, added: ["a.txt"], modified: [], deleted: [] } },
      });
    });
    const apply = withLock(async () => {
      acquired.resolve();
      await lockGate.promise;
      await d.p.ensureAuthorized(proj.id, BG);
    });
    await acquired.promise;
    const rem = d.p.remove(proj.id, { stopTasks: true }, BG);
    await stopWait.promise;
    lockGate.resolve();
    await failCode(apply, "project_not_found");
    eq([(await rem).deleted, events], [proj.id, ["stopped:S1"]]);

    let ref!: Awaited<ReturnType<typeof projFx>>;
    const c = await projFx({
      stopTicket: async (id) => void (await ref.cProj((st) => void (st.cancellations[id] = { reason: "新", requestedAt: Date.now() + 1000, cancellationId: "newer" }))),
    });
    ref = c;
    await c.cProj((st) => void (st.cancellations["T-R"] = { reason: "旧", requestedAt: 100, cancellationId: "older" }));
    await c.p.reconcileCancellations(BG);
    eq((await c.pSnap())?.cancellations["T-R"]?.cancellationId, "newer");
  });

  it("searches history past pagination, fences dir changes/caps & blocks non-main tools", async () => {
    const f = await projFx();
    const [a, b] = [await f.project("a"), await f.project("b")];
    const [same, other, del] = [await f.topic("same", a.id), await f.topic("other", b.id), await f.topic("del", a.id)];
    for (const [c, kind, text] of [
      [same.conv, "pi.user", "needle shared fact"], [same.conv, "pi.system", "needle system"],
      [other.conv, "pi.user", "needle other"], [del.conv, "pi.user", "needle del"],
    ] as const) await f.writeMsg(c, kind, text);
    for (let i = 0; i < 125; i++) await f.writeMsg(same.conv, "pi.user", `fill ${i}`);
    const newer: string[] = [];
    for (let i = 0; i < 21; i++) newer.push((await f.topic(`n${i}`, a.id)).record.id);
    await f.cState((st) => {
      st.topics![del.record.id]!.deletedAt = Date.now();
      st.topics![same.record.id]!.updatedAt = 1;
      newer.forEach((id, i) => void (st.topics![id]!.updatedAt = 100 + i));
    });
    eq(await f.p.searchHistory(a.id, "needle"), [oc({ topicId: same.record.id, role: "user", excerpt: "needle shared fact" })]);
    for (let i = 0; i < 25; i++) await f.writeMsg(same.conv, "pi.user", `bounded ${i}`);
    eq((await f.p.searchHistory(a.id, "bounded")).length, 20);

    const auth = (id: string) => f.p.ensureAuthorized(id);
    fs.renameSync(a.workspaceDir, `${a.workspaceDir}-orig`);
    fs.mkdirSync(a.workspaceDir);
    await failCode(auth(a.id), "project_directory_changed");
    mo(await f.view(a.id), { availability: "unavailable", error: strC("目录身份") });
    const reb = await f.p.patch(a.id, { workspaceDir: a.workspaceDir, expectedRevision: a.revision });
    eq([reb.directoryId !== a.directoryId, reb.availability], [true, "ready"]);

    const reg = new ProjectDirectoryRegistry({ deviceId: "local", filePath: j(f.dir, "ep", "g.json"), scratchRoot: j(f.dir, "es") });
    const authSpy = vi.spyOn(f.env, "authorizeProjectDirectory").mockImplementation(async (_d, i) => reg.authorize(i));
    const real = await f.project("real-d");
    fs.renameSync(real.workspaceDir, `${real.workspaceDir}-mv`);
    await failCode(auth(real.id), "project_directory_unavailable", { status: 409 });
    eq((await f.p.patch(real.id, { workspaceDir: `${real.workspaceDir}-mv`, expectedRevision: real.revision })).availability, "ready");
    authSpy.mockRestore();

    const boom = new Error("storage failure");
    vi.spyOn(f.env, "authorizeProjectDirectory").mockRejectedValueOnce(boom);
    await rejB(auth(b.id), boom);
    mo(await f.view(b.id), { availability: "unavailable", error: strC("storage failure") });

    for (const [caps, online, avail, errPart] of [
      [["worker-isolation-unavailable"], true, "unavailable", "隔离"],
      [["fs", "bash"], true, "unavailable", undefined],
      [["fs", "bash"], false, "offline", undefined],
    ] as const) {
      f.env.capabilities = [...caps];
      f.env.online = online;
      const v = await f.view(a.id);
      eq(v?.availability, avail);
      if (errPart) has(v?.error, errPart);
    }
    f.env.online = true;
    f.env.capabilities = ["worker-isolation"];

    for (const kind of ["worker", "subagent", "settings", "deleted"] as const) {
      const toolName = kind === "worker" ? "kulo_project_create" : "kulo_conversation_rename";
      const args = kind === "worker"
        ? { command_id: "forb", name: "forb", device_id: "local", workspace_dir: f.dir }
        : { title: "禁止改名" };
      f.scripted.setHandlers({ fallback: [toolTurn(toolName, args), textTurn("done")] });
      const c = await f.h.createConversation({ ownership: { kind: "ownerless" }, agent: { model: M_PT, extensions: [f.tools] } }, BG);
      const rec: TopicSummary = { id: `t-${c.id}`, conversationId: Number(c.id), title: "保留标题", createdAt: 1, updatedAt: 1 };
      await f.h.commit(async (tx) => {
        const st = await tx.doc(KuloStateDoc);
        if (kind !== "settings") {
          st.topics![rec.id] = { ...rec, ...(kind === "deleted" ? { deletedAt: 2 } : {}) };
          st.conversationToTopic![String(c.id)] = rec.id;
        }
        if (kind === "worker") st.conversationToTicket[String(c.id)] = "w";
        if (kind === "subagent") st.conversationToSubagent = { ...st.conversationToSubagent, [String(c.id)]: "s" };
        await injectEventToolsInTx(tx, c.id, [toolName]);
      }, BG);
      await (await c.submit({ type: "input", content: "try" }, BG)).wait(BG);
      has(JSON.stringify((await c.entries({}, 50, undefined, BG)).items.filter(ToolResultEntry.is)), "只有主脑");
      const st = await f.snap();
      if (kind !== "settings") eq(st?.topics?.[rec.id]?.title, "保留标题");
      eq(st?.topics?.root?.title, "与 Kulo 对话");
    }
  });
});

describe("project HTTP, WS sync, offline boundaries & stop replay", () => {
  it("guards routes, syncs CRUD & guarded delete over WS, browses remote Env", async () => {
    const f = await createHubFixture({
      http: true, prefix: "kulo-ph-", modelId: "p-http", enableLocalEnv: true,
      config: { envTokens: { remote: NODE_TOK }, workerEnvIds: ["remote"] },
    });
    const api = f.api!;
    const routes: Array<[string, string, unknown?]> = [
      ["GET", API_P], ["GET", `${API_P}/directories?deviceId=local`],
      ["POST", API_P, { commandId: "u", name: "U", deviceId: "local", workspaceDir: f.dir }],
      ["PATCH", `${API_P}/m`, { name: "U" }], ["DELETE", `${API_P}/m`, {}], ["POST", "/api/topics", { title: "U", projectId: "m" }],
    ];
    for (const token of [null, NODE_TOK]) {
      for (const [m, p, b] of routes) eq((await api.request(m, p, { body: b, token })).status, 401);
    }
    for (const b of [null, []]) {
      for (const [m, p] of routes.slice(2)) eq((await api.request(m, p, { body: b })).status, 400);
    }
    eq([(await api.get(`${API_P}/directories`)).status, (await api.post("/api/topics", { projectId: 123 })).status], [400, 400]);

    const clients = await Promise.all([0, 1].map(() => connectHubWs(f.server!.clientWsUrl)));
    const wsAll = <T>(fn: (c: (typeof clients)[number], i: number) => Promise<T>) => Promise.all(clients.map(fn));
    await wsAll((c) => c.waitType("hub.snapshot"));

    const wsDir = j(f.dir, "projects", "cr");
    const inp = { commandId: "hp", name: "HP", deviceId: "local", workspaceDir: wsDir, createDirectory: true };
    const cr = await api.post<{ project: ProjectView }>(API_P, inp);
    const proj = cr.data.project;
    eq([cr.status, fs.statSync(wsDir).isDirectory(), (await api.post<{ project: ProjectView }>(API_P, inp)).data.project.id], [201, true, proj.id]);
    await wsAll((c) => c.waitType("hub.projects", (m) => m.projects.some((x) => x.id === proj.id)));

    const ren = await api.patch<{ project: ProjectView }>(`${API_P}/${proj.id}`, { name: "Ren", expectedRevision: proj.revision });
    eq([ren.status, ren.data.project.revision > proj.revision, (await api.patch(`${API_P}/${proj.id}`, { name: "Stale", expectedRevision: proj.revision })).status], [200, true, 409]);

    const top = (await api.post<TopicSummary>("/api/topics", { title: "PT", projectId: proj.id })).data;
    await wsAll((c) => c.waitType("hub.topics", (m) => m.topics.some((x) => x.id === top.id && x.projectId === proj.id)));

    const wrk = await f.hub.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "p-http" } } }, BG);
    const keep = j(wsDir, "keep.txt");
    writeFile(keep, "survive");
    await f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-H"] = mkT("T-H", {
        status: "waiting", waiting: { reason: "user", since: Date.now() }, projectId: proj.id, directoryId: proj.directoryId,
        grantRevision: proj.grantRevision, workspaceDir: wsDir, workerConversationId: Number(wrk.id), originTopicId: top.id, originConversationId: top.conversationId,
      });
      st.conversationToTicket[String(wrk.id)] = "T-H";
    }, BG);
    const rej = await api.del(`${API_P}/${proj.id}`, {});
    eq([rej.status, (rej.data as { code: string }).code], [409, ERR_RUN]);
    const marks = clients.map((c) => c.mark());
    eq([(await api.del(`${API_P}/${proj.id}`, { stopTasks: true })).status, rd(keep)], [200, "survive"]);
    await Promise.all(clients.flatMap((c, i) => [
      c.waitForJson((m) => m.type === "hub.projects" && !m.projects.some((x) => x.id === proj.id), { after: marks[i] }),
      c.waitForJson((m) => m.type === "hub.topics" && !m.topics.some((x) => x.id === top.id), { after: marks[i] }),
    ]));

    const remParent = j(f.dir, "rem-p");
    const remDir = j(remParent, "ex");
    writeFile(j(remDir, "f.txt"), "rem");
    await startEnvAgent({ hubUrl: f.server!.envWsUrl, envId: "remote", rootDir: j(f.dir, "rem-rt"), authToken: NODE_TOK, reconnect: false });
    const list = await api.get<ProjectDirectoryListing>(`${API_P}/directories?deviceId=remote&path=${encodeURIComponent(remParent)}`);
    mo(list.data, { deviceId: "remote", entries: [{ name: "ex", path: remDir }] });
    const rc = await api.post<{ project: ProjectView }>(API_P, { commandId: "rp", name: "R", deviceId: "remote", workspaceDir: remDir });
    eq([rc.status, rc.data.project.deviceId, (await api.del(`${API_P}/${rc.data.project.id}`, {})).status, rd(j(remDir, "f.txt"))], [201, "remote", 200, "rem"]);
  });

  it.each(["offline", "directory-unavailable"] as const)("keeps Hub tools usable when %s without leaking Hub files", async (mode) => {
    let queue: ReturnType<typeof textTurn>[] = [];
    const f = await createHubFixture({ prefix: "kulo-po-", enableLocalEnv: true, modelId: "gpt-4o", respond: () => queue.shift() ?? textTurn("ok") });
    const h = f.hub;
    const send = async (topicId: string, text: string, next = [textTurn("ok")]) => {
      queue = [...next];
      eq((await sendAndWait(h, text, { topicId })).status, "done");
    };
    const ws = j(f.dir, "proj");
    writeFile(j(f.localEnvRoot, "b.txt"), "HUB_CANARY");
    writeFile(j(ws, "b.txt"), "proj-content");
    const proj = await h.projects.create({ commandId: "cp", name: "U", deviceId: "local", workspaceDir: ws });
    const [hist, top, oth] = [await h.createTopic("旧", BG, proj.id), await h.createTopic("管", BG, proj.id), await h.createTopic("普", BG)];
    await send(hist.id, "off-needle 保留");
    await send(oth.id, "off-needle other");

    if (mode === "offline") mockLocalOffline(h);
    else {
      fs.renameSync(ws, `${ws}-mv`);
      await failCode(h.projects.ensureAuthorized(proj.id), "project_directory_unavailable");
    }
    const createEnv = h.envManager.createExecutionEnv.bind(h.envManager);
    const reads: Array<{ mock: { calls: unknown[] } }> = [];
    const defEnv = vi.spyOn(h.envManager, "createExecutionEnv").mockImplementation((...args) => {
      const env = createEnv(...args);
      for (const op of ["openBinaryReader", "readBinaryFile", "openTextLineReader", "readTextLines", "readTextFile"] as const) {
        reads.push(vi.spyOn(env, op));
      }
      return env;
    });
    const prjEnv = vi.spyOn(h.envManager, "createWorkerExecutionEnv");
    const auth = vi.spyOn(h.envManager, "authorizeProjectDirectory");
    if (mode === "directory-unavailable") {
      const att = h.uploads.saveUpload({ name: "test.txt", bytes: Buffer.from("project draft"), ownerId: "local" });
      const read = vi.spyOn(h.uploads, "readUploadBytes");
      const before = f.scripted!.calls.length;
      await failCode(h.sendUserMessage("读文件", { topicId: top.id, requestId: "blocked" }), "project_directory_unavailable");
      await failCode(h.sendUserMessage("带附件", {
        topicId: top.id, requestId: "blocked-file", attachments: [att],
      }), "project_directory_unavailable");
      expect(read).not.toHaveBeenCalled();
      expect(defEnv).not.toHaveBeenCalled();
      eq(f.scripted!.calls.length, before);
      eq((await h.getTopicView(top.id)).messages, []);
      eq(await h.hasSubmittedRequest(top.id, "blocked-file"), false);
    }
    // A revoked directory blocks new project turns. Authorized Hub metadata remains manageable from ordinary chat.
    const management = mode === "offline" ? top : oth;
    const queries = ["kulo_projects", "kulo_project_conversations", "kulo_project_history", "kulo_project_update"];
    await send(management.id, "查项目", [
      fauxAssistantMessage(queries.map((q) => fauxToolCall("tool_search", { query: q, limit: 3 })), { stopReason: "toolUse" }),
      toolTurn("kulo_projects", {}),
      toolTurn("kulo_project_conversations", { project_id: proj.id }),
      toolTurn("kulo_project_history", { project_id: proj.id, query: "off-needle" }),
      toolTurn("kulo_project_update", { project_id: proj.id, expected_revision: proj.revision, name: "Renamed", notes: `notes-${mode}` }),
      textTurn("done") ]);
    const conv = (await h.harness.conversation(management.conversationId as ConversationId, BG))!;
    const res = allToolResults(await conv.context(BG)).filter((r) => r.toolName !== "tool_search");
    eq([res.map((r) => r.toolName), res.every((r) => !r.isError)], [queries, true]);
    eq(JSON.parse(toolResultText(res[0])), [oc({ id: proj.id, availability: mode === "offline" ? "offline" : "unavailable" })]);
    eq(JSON.parse(toolResultText(res[2])), [oc({ topicId: hist.id, excerpt: "off-needle 保留" })]);
    eq((await h.projects.get(proj.id)).name, "Renamed");
    eq([(await h.projects.get(proj.id)).notes, auth.mock.calls.length, prjEnv.mock.calls.length], [`notes-${mode}`, 0, 0]);

    if (mode === "offline") {
      expect(defEnv).not.toHaveBeenCalled();
      await send(top.id, "读文件", [toolTurn("read", { path: "b.txt" }), textTurn("不可用")]);
      const readRes = allToolResults(await conv.context(BG)).find((r) => r.toolName === "read")!;
      eq(readRes.isError, true);
      has(toolResultText(readRes), "目录所在设备离线");
    }
    expect(reads.flatMap((read) => read.mock.calls)).toEqual([]);
    noHas(JSON.stringify(allToolResults(await conv.context(BG))), "HUB_CANARY");
    expect(auth).not.toHaveBeenCalled();
  });

  it("replays interrupted topic-deletion & direct-stop cancellations across Hub restart", async () => {
    const f = await createHubFixture({
      prefix: "kulo-ps-", enableLocalEnv: true, modelId: "gpt-4o",
    });
    const h = f.hub;
    const coder = await saveFixtureMember(h);
    const [t1, t2] = [await h.createTopic("删会话", BG), await h.createTopic("直停", BG)];
    const schedule = { memberId: coder.id, executeAt: new Date(Date.now() + 86_400_000).toISOString(), envId: "local" };
    await failCode(h.dispatchTicket({ ...schedule, commandId: "mismatch", title: "W", goal: "g", scope: "s",
      role: "scout", originConversationId: t1.conversationId }), "member_unavailable");
    const [c1, c2] = [
      await h.dispatchTicket({ ...schedule, commandId: "ow", title: "W1", goal: "g", scope: "s", originConversationId: t1.conversationId }),
      await h.dispatchTicket({ ...schedule, commandId: "ds", title: "W2", goal: "g", scope: "s", originConversationId: t2.conversationId }),
    ];
    const off = mockLocalOffline(h);
    const pending = await h.harness.snapshot(KuloStateDoc, BG);
    for (const task of [c1, c2]) {
      const ticket = pending!.tickets[task.id]!;
      eq([ticket.status, ticket.waiting?.reason, ticket.memberExecution?.memberId], ["waiting", "time", coder.id]);
    }

    await failCode(h.deleteTopic(t1.id), "topic_tasks_running");
    const stopSpy = vi.spyOn(h, "stopTicket").mockRejectedValueOnce(new Error("stop err"));
    await rejT(h.deleteTopic(t1.id, BG, { stopTasks: true }), "stop err");
    stopSpy.mockRestore();

    const child = await h.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "gpt-4o" } } }, BG);
    const childId = `${c2.id}:S-01`;
    const before = await h.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const tk = st.tickets[c2.id]!;
      Object.assign(tk, { status: "running", waiting: undefined });
      st.slots.holders = [c2.id];
      st.slots.writeHolders = [c2.id];
      st.subagents = {
        [childId]: {
          id: childId, ticketId: c2.id, name: "ch", role: "coder", roleLabel: "子",
          parentConversationId: tk.workerConversationId, conversationId: Number(child.id),
          readOnly: false, runs: 1, createdAt: 1, updatedAt: 1, state: "running",
        },
      };
      st.conversationToSubagent = { [String(child.id)]: childId };
      return { wId: tk.workerConversationId, epoch: tk.runEpoch };
    }, BG);
    const origConv = h.harness.conversation.bind(h.harness);
    const convSpy = vi.spyOn(h.harness, "conversation").mockImplementation(async (...args) => {
      const found = await origConv(...args);
      if (found && Number(args[0]) === before.wId) vi.spyOn(found, "abort").mockRejectedValueOnce(new Error("abort err"));
      return found;
    });
    await rejT(h.stopTicket(c2.id, "用户直接停止", BG, "ds-cmd"), "abort err");
    convSpy.mockRestore();
    mo((await h.harness.snapshot(KuloStateDoc, BG))?.tickets[c2.id], { status: "stopped", cleanupPending: true, runEpoch: before.epoch + 1 });

    await f.close();
    off.mockRestore();
    const re = (await createHubFixture({
      models: f.models, enableLocalEnv: true, modelId: "gpt-4o",
      config: { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot },
    })).hub;
    const rec = (await re.harness.snapshot(KuloStateDoc, BG))!;
    mo(rec.tickets[c1.id], { status: "stopped", cleanupPending: false });
    mo(rec.tickets[c2.id], { status: "stopped", cleanupPending: false, stoppedReason: "用户直接停止" });
    eq([rec.subagents?.[childId]?.state, rec.slots.holders.includes(c2.id), rec.slots.writeHolders?.includes(c2.id)], ["stopped", false, false]);
    eq((await re.harness.snapshot(KuloProjectsDoc, BG))?.cancellations, {});
    await expect(re.stopTicket(c2.id, "用户直接停止", BG, "ds-cmd")).resolves.toMatchObject({ status: "stopped" });
    await rejT(re.steerTicket({ commandId: "late", ticketId: c1.id, text: "go" }), /stopped|closed/i);
    eq(f.scripted!.calls, []);
  });
});

describe("recent work context", () => {
  const mkProj = (id: string, patch: Partial<ProjectRecord> = {}): ProjectRecord => ({
    id, name: `项目 ${id}`, deviceId: "local", workspaceDir: `/p/${id}`, directoryId: id,
    revision: 1, grantRevision: 1, notes: `背景 ${id}`, createdAt: 1, updatedAt: 1, ...patch,
  });
  const rw = (tickets: Record<string, TicketRecord>, edit?: (s: KuloDurableState, p: KuloProjectsState) => void) => {
    const root = Number(ROOT_CONVERSATION_ID);
    const state: KuloDurableState = {
      nextTicketNumber: 1, tickets, commandIndex: {}, conversationToTicket: {},
      topics: { root: { id: "root", conversationId: root, title: "主话题", createdAt: 1, updatedAt: 1 } },
      conversationToTopic: { [root]: "root" }, slots: { holders: [] },
    };
    const projects: KuloProjectsState = {
      projects: {}, commands: {}, bindings: {}, needsAuthorization: {}, cleanup: {}, errors: {}, cancellations: {},
    };
    edit?.(state, projects);
    const build = (o: { conversationId?: number; enabled?: boolean } = {}) =>
      buildRecentWorkSnapshot({ state, projects, conversationId: o.conversationId ?? root, enabled: o.enabled });
    return { state, projects, build, snap: build() };
  };

  it("scopes projects, keeps revisions stable, bounds untrusted text & prioritizes outcomes", () => {
    const grant = (id: string) => {
      const p = mkProj(id);
      return { projectId: id, directoryId: p.directoryId, workspaceDir: p.workspaceDir, grantRevision: p.grantRevision };
    };
    const a = rw({
      own: mkT("own", { ...grant("p1"), status: "waiting", waiting: { reason: "user", since: 9, detail: "确定颜色" } }),
      other: mkT("other", { ...grant("p2"), originTopicId: "root", title: "私密内容" }),
    }, (s, p) => {
      s.topics!.root!.projectId = "p1";
      p.projects = { p1: mkProj("p1"), p2: mkProj("p2") };
    });
    mo(a.snap, { enabled: true, projectId: "p1", topicId: "root" });
    chk(a.snap.content, ["确定颜色"], ["背景 p1", "私密内容", "当前话题", "当前会话背景", "项目背景"]);
    a.state.topics!.root!.title = "111";
    a.projects.projects.p1!.notes = "NOTES_OUT";
    a.state.tickets.own!.latestReport = { state: "progress", summary: "PROG", at: 9 };
    eq(a.build(), a.snap);
    a.projects.projects.p1!.grantRevision++;
    noHas(a.build().content, "确定颜色");

    const g = rw({
      act: mkT("act", { ...grant("p1"), originTopicId: "arch" }),
      rdy: mkT("rdy", { status: "ready", latestReport: { state: "ready", summary: "方案", at: 10 } }),
      cls: mkT("cls", { status: "closed", title: "秘密" }),
      arR: mkT("arR", { status: "ready", originTopicId: "arch", title: "归档旧" }),
    }, (s, p) => {
      s.topics!.arch = { id: "arch", title: "旧", conversationId: 20, archived: true, createdAt: 1, updatedAt: 1 };
      p.projects.p1 = mkProj("p1");
    }).snap.content;
    chk(g, ["act", "ready_for_review"], ["秘密", "归档旧"]);

    const r = rw({ a: mkT("a"), b: mkT("b") });
    r.state.topics!.root!.updatedAt = 999999;
    r.state.tickets = { b: { ...r.state.tickets.b!, updatedAt: 900 }, a: { ...r.state.tickets.a!, updatedAt: 600 } };
    eq(r.build(), r.snap);
    Object.assign(r.state.tickets.a!, { status: "waiting", waiting: { reason: "env", since: 1000, detail: "等待上线" } });
    const r1 = r.build();
    eq([r1.content.includes("等待上线"), r1.revision !== r.snap.revision], [true, true]);

    const del = rw({ sec: mkT("sec", { title: "其他秘密" }) }, (s, p) => {
      s.topics!.root!.projectId = "gone";
      p.projects.gone = mkProj("gone", { deletedAt: 10 });
      s.conversationToTicket["100"] = "sec";
    });
    chk(del.snap.content, ["The directory linked to this conversation is unavailable"], ["其他秘密"]);
    mo(del.build({ conversationId: 100 }), { enabled: false, content: "" });
    del.state.topics!.root!.deletedAt = 11;
    mo(del.build(), { enabled: false, content: "" });

    const lim = rw({ huge: mkT("huge", { title: "x".repeat(20000), scope: "y".repeat(20000), goal: "z".repeat(20000) }) });
    le(lim.snap.content.length, RECENT_WORK_LIMIT);
    mo(lim.build({ enabled: false }), { enabled: false, content: "", revision: "disabled" });

    const pri = rw({
      running: mkT("running", { createdAt: 300 }),
      newer: mkT("newer", { createdAt: 400 }),
      waiting: mkT("waiting", { status: "waiting", waiting: { reason: "user", since: 1, detail: "WAIT_DEC" } }),
      ready: mkT("ready", { status: "ready", latestReport: { state: "ready", summary: "RDY_RES", at: 10 } }),
      blocked: mkT("blocked", { status: "blocked", latestReport: { state: "blocked", summary: "BLK_RSN", at: 20 } }),
      failed: mkT("failed", { status: "failed", createdAt: 500 }),
      closed: mkT("closed", { status: "closed" }),
    }, (s) => {
      for (const it of Object.values(s.tickets)) {
        it.title = "长标题".repeat(100);
        it.goal = "长目标".repeat(100);
      }
    });
    const pc = pri.snap.content;
    const rows = pc.split("\n").filter((l) => l.startsWith("- "));
    eq([rows.length, rows.map((l) => l.split(" · ")[0])], [RECENT_WORK_TICKET_LIMIT, ["- blocked", "- waiting", "- ready", "- newer", "- running"]]);
    chk(pc, ["BLK_RSN", "WAIT_DEC", "RDY_RES", "1 additional ticket(s) in scope"], ["- closed"]);
    le(pc.length, RECENT_WORK_LIMIT);
    pri.state.tickets = Object.fromEntries(Object.entries(pri.state.tickets).reverse());
    eq(pri.build().content, pc);

    const out = rw({
      a: mkT("a", { status: "ready", latestReport: { state: "ready", summary: "旧结果", at: 10 } }),
      b: mkT("b", { status: "failed", latestReport: { state: "failed", summary: "失败", at: 20 } }) });
    out.state.tickets.a!.updatedAt = 999;
    eq(out.build(), out.snap);
    out.state.tickets.a!.latestReport!.summary = "新结果";
    has(out.build().content, "新结果");
    out.state.tickets.a!.status = "closed";
    noHas(out.build().content, "新结果");
    Object.assign(out.state.tickets.b!, { status: "stopped", stoppedReason: "用户取消" });
    has(out.build().content, "用户取消");
  });
});
