import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  Harness, ROOT_CONVERSATION_ID, ToolResultEntry, createRegistry,
  type Conversation, type ConversationId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { KuloEnvAgent } from "@kulo/env";
import { KuloStateDoc, type KuloHub } from "@kulo/hub";
import type {
  HubToClientMessage, ProjectDirectoryGrant, ProjectDirectoryListing,
  ProjectRecord, ProjectView, TicketRecord, TopicSummary,
} from "@kulo/protocol";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { KuloProjects, KuloProjectsDoc, type KuloProjectsState, type ProjectEnvManager } from "../packages/hub/src/projects.js";
import { buildRecentWorkSnapshot, RECENT_WORK_LIMIT, RECENT_WORK_TICKET_LIMIT } from "../packages/hub/src/recent-work.js";
import { ensureDefaultRootTopic, type KuloDurableState } from "../packages/hub/src/state.js";
import { injectEventToolsInTx } from "../packages/hub/src/tool-surface.js";
import { createProjectToolsExtension, type ProjectController } from "../packages/hub/src/tools-projects.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  allToolResults, createHubFixture, createScriptedModels, textTurn, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const BG = BACKGROUND_CONTEXT;
const NODE_TOK = "project-http-env-test-token";

afterEach(() => {
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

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
      revision: inp.revision ?? 1, scratchRoot: path.join(path.dirname(ws), "scratch"), platform: process.platform,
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

const mkTicket = (id: string, patch: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: id, title: `工作 ${id}`, goal: `目标 ${id}`, scope: `范围 ${id}`,
  role: "coder", status: "running", envId: "local", workspaceDir: "/project",
  workerConversationId: 100, runEpoch: 1, createdAt: 10, updatedAt: 10, ...patch,
});

async function projFx(opts: { dir?: string; env?: MockProjectEnv; stopTicket?: (id: string, reason: string) => Promise<unknown> } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-proj-");
  const env = opts.env ?? new MockProjectEnv();
  const scripted = createScriptedModels({ provider: "pt", modelId: "m" });
  const registry = createRegistry();
  let projects!: KuloProjects;
  let h!: Harness;
  const ctrl: ProjectController = {
    listProjects: (c, d) => projects.list(c, d),
    listProjectTopics: (id, c, d) => projects.listTopics(id, c, d),
    createProject: (i, c) => projects.create(i, c),
    patchProject: (id, p, c) => projects.patch(id, p, c),
    deleteProject: (id, i, c) => projects.remove(id, i, c),
    restoreProject: (id, c) => projects.restore(id, c),
    moveProjectTopic: (id, p, c) => projects.moveTopic(id, p, c),
    renameProjectTopic: async (id, title, c) => h.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).topics![id]!;
      t.title = title;
      return t;
    }, c),
    restoreProjectTopic: (id, c) => projects.restoreTopic(id, c),
    searchProjectHistory: (id, q, c) => projects.searchHistory(id, q, c),
  };
  const tools = createProjectToolsExtension(ctrl);
  registry.install(tools);
  h = await Harness.open(await openNodeSqliteStorage(path.join(dir, "state.sqlite")), { models: scripted.models, registry }, BG);
  registerCleanup(() => h.close(BG));
  await h.root(BG, { agent: { model: { provider: "pt", modelId: "m" } } });
  await h.commit(async (tx) => ensureDefaultRootTopic(await tx.doc(KuloStateDoc)), BG);
  const stopTicket = opts.stopTicket ?? vi.fn(async (id: string) => {
    expect((await h.snapshot(KuloStateDoc, BG))?.tickets[id]?.status).toBe("stopped");
  });
  projects = new KuloProjects({ harness: h, envManager: env, stopTicket });
  const snap = () => h.snapshot(KuloStateDoc, BG);
  const pSnap = () => h.snapshot(KuloProjectsDoc, BG);
  const view = async (id: string) => (await projects.list()).find((p) => p.id === id);
  const cState = (fn: (st: KuloDurableState) => void) => h.commit(async (tx) => fn(await tx.doc(KuloStateDoc)), BG);
  const cProj = (fn: (st: KuloProjectsState) => void) => h.commit(async (tx) => fn(await tx.doc(KuloProjectsDoc)), BG);
  const project = async (name: string, deviceId = "local") => {
    const ws = path.join(dir, name);
    fs.mkdirSync(ws, { recursive: true });
    return projects.create({ commandId: `c-${deviceId}-${name}`, name, deviceId, workspaceDir: ws });
  };
  const topic = async (name: string, projectId?: string) => {
    const conv = await h.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "pt", modelId: "m" } },
    }, BG);
    const record: TopicSummary = {
      id: `t-${conv.id}`, conversationId: Number(conv.id), title: name,
      projectId: projectId ?? null, createdAt: Date.now(), updatedAt: Date.now(),
    };
    await cState((st) => {
      st.topics![record.id] = record;
      st.conversationToTopic![String(conv.id)] = record.id;
    });
    return { record, conv };
  };
  const writeMsg = async (c: Conversation, kind: string, text: string) => {
    const role = kind === "pi.user" ? "user" : kind === "pi.system" ? "system" : "assistant";
    const content = kind === "pi.user" ? text : [{ type: "text", text }];
    await (await c.submit({ type: "write", entry: { kind, model: [{ role, content }] } }, BG)).wait(BG);
  };
  return { dir, env, scripted, h, projects, project, topic, tools, stopTicket, snap, pSnap, view, cState, cProj, writeMsg };
}

describe("durable project registry & tool guards", () => {
  it("deduplicates creation, recovers lost replies, blocks aliases & enforces move/proto guards", async () => {
    const f = await projFx();
    const inp = { commandId: "c1", name: "项目", deviceId: "local", workspaceDir: path.join(f.dir, "ex") };
    fs.mkdirSync(inp.workspaceDir);
    fs.writeFileSync(path.join(inp.workspaceDir, "keep.txt"), "orig");
    const [p1, p2] = await Promise.all([f.projects.create(inp), f.projects.create(inp)]);
    expect([p1.id === p2.id, f.env.auths.length]).toEqual([true, 1]);
    await f.h.close(BG);

    const re = await projFx({ dir: f.dir, env: f.env });
    expect([(await re.projects.create(inp)).id, f.env.auths.length]).toEqual([p1.id, 1]);
    expect((await re.projects.list())[0]).toMatchObject({ id: p1.id, scratchRoot: expect.any(String), platform: process.platform });
    await expect(re.projects.create({ ...inp, name: "other" })).rejects.toMatchObject({ status: 409, code: "project_command_conflict" });

    const lost = { commandId: "lost", name: "new", deviceId: "local", workspaceDir: path.join(re.dir, "new"), createDirectory: true };
    re.env.failNext = true;
    await expect(re.projects.create(lost)).rejects.toThrow("transport lost");
    fs.writeFileSync(path.join(lost.workspaceDir, "keep.txt"), "survives");
    await re.h.close(BG);

    const re2 = await projFx({ dir: f.dir, env: f.env });
    const created = await re2.projects.create(lost);
    expect([f.env.auths.at(-2)!.projectId, f.env.auths.at(-1)!.projectId]).toEqual([created.id, created.id]);
    expect(fs.readFileSync(path.join(lost.workspaceDir, "keep.txt"), "utf8")).toBe("survives");

    const alias = path.join(re2.dir, "alias");
    fs.symlinkSync(p1.workspaceDir, alias, "dir");
    await expect(re2.projects.create({ commandId: "al", name: "al", deviceId: "local", workspaceDir: alias }))
      .rejects.toMatchObject({ code: "project_directory_duplicate", details: { projectId: p1.id } });
    expect(re2.env.revokes).toHaveLength(1);
    await re2.projects.create({ commandId: "rem", name: "src", deviceId: "remote", workspaceDir: p1.workspaceDir });
    expect(await re2.projects.list()).toHaveLength(3);

    const { record } = await re2.topic("conv");
    expect(await re2.projects.moveTopic(record.id, p1.id)).toMatchObject({ projectId: p1.id });
    expect(await re2.projects.patch(p1.id, { expectedRevision: 1, notes: "facts" })).toMatchObject({ revision: 2, notes: "facts" });
    await re2.cState((st) => {
      st.tickets.W = mkTicket("W", { projectId: p1.id, originTopicId: record.id, originConversationId: record.conversationId, status: "waiting" });
    });
    await expect(re2.projects.moveTopic(record.id, created.id)).rejects.toMatchObject({ code: "project_tasks_running" });
    await expect(re2.projects.moveTopic("root", p1.id)).rejects.toMatchObject({ code: "master_topic_immutable" });
    await expect(re2.projects.get("__proto__")).rejects.toMatchObject({ code: "project_not_found" });
    await expect(re2.projects.restoreTopic("__proto__")).rejects.toMatchObject({ code: "topic_not_found" });
  });

  it("handles offline delete/restore, failed rebind & cross-device binding cleanup recovery", async () => {
    const f = await projFx();
    const a = await f.project("a");
    const b = await f.project("b");
    const live = await f.topic("live", a.id);
    const earlier = await f.topic("del", a.id);
    const sep = await f.topic("sep", b.id);
    await f.cState((st) => {
      st.topics![earlier.record.id]!.deletedAt = 12;
      st.topics![earlier.record.id]!.deletionId = "ind";
      st.tickets.OWN = mkTicket("OWN", { projectId: a.id, originTopicId: live.record.id, status: "waiting" });
      st.tickets.OUT = mkTicket("OUT", { projectId: b.id, originTopicId: live.record.id, status: "running" });
      st.tickets.OTH = mkTicket("OTH", { projectId: b.id, originTopicId: sep.record.id, status: "waiting" });
    });
    await expect(f.projects.remove(a.id)).rejects.toMatchObject({ code: "project_tasks_running" });
    f.env.online = false;
    expect(await f.projects.remove(a.id, { stopTasks: true })).toMatchObject({ deleted: a.id, cleanupPending: true });
    expect([vi.mocked(f.stopTicket).mock.calls.length, f.env.revokes.length]).toEqual([2, 0]);
    const s1 = await f.snap();
    expect([
      s1?.tickets.OWN?.status,
      s1?.tickets.OUT?.status,
      s1?.tickets.OTH?.status,
      fs.existsSync(a.workspaceDir),
    ]).toEqual(["stopped", "stopped", "waiting", true]);

    expect(await f.projects.restore(a.id)).toMatchObject({ id: a.id, availability: "offline" });
    const s2 = await f.snap();
    expect([s2?.topics?.[live.record.id]?.deletedAt, s2?.topics?.[earlier.record.id]?.deletedAt]).toEqual([undefined, 12]);
    f.env.online = true;
    await expect(f.projects.ensureAuthorized(a.id)).rejects.toMatchObject({ code: "project_cleanup_pending" });
    await f.projects.reconcileDevice("local");
    await f.projects.ensureAuthorized(a.id);
    expect((await f.projects.listTopics(a.id)).map((t) => t.id)).toEqual([live.record.id]);
    expect((await f.projects.listTopics(a.id, BG, true)).map((t) => t.id)).toContain(earlier.record.id);

    const curA = await f.projects.get(a.id);
    await expect(f.projects.patch(a.id, { workspaceDir: b.workspaceDir, expectedRevision: curA.revision }))
      .rejects.toMatchObject({ code: "project_directory_duplicate" });
    expect((await f.view(a.id))?.availability).toBe("unavailable");
    await f.projects.ensureAuthorized(a.id);
    expect((await f.view(a.id))?.availability).toBe("ready");

    const orig = await f.project("b-orig");
    const tgt = path.join(f.dir, "b-tgt");
    fs.mkdirSync(tgt);
    const origCommit = f.h.commit.bind(f.h);
    let crashed = false;
    const spy = vi.spyOn(f.h, "commit").mockImplementation(async (...args) => {
      const st = await f.pSnap();
      if (!crashed && st?.projects[orig.id]?.deviceId === "remote") {
        crashed = true;
        expect(Boolean(st.cleanup[`local:${orig.id}`])).toBe(true);
        throw new Error("crash before revoke");
      }
      return origCommit(...args);
    });
    await expect(f.projects.patch(orig.id, { deviceId: "remote", workspaceDir: tgt, expectedRevision: orig.revision }))
      .rejects.toThrow("crash before revoke");
    spy.mockRestore();
    await f.h.close(BG);

    const r2 = await projFx({ dir: f.dir, env: f.env });
    await r2.projects.reconcileDevice("local");
    expect([f.env.grants.has(`local:${orig.id}`), f.env.grants.has(`remote:${orig.id}`)]).toEqual([false, true]);
    expect((await r2.pSnap())?.cleanup[`local:${orig.id}`]).toBeUndefined();

    const p3 = await r2.project("p-orig");
    const t3 = path.join(r2.dir, "p-tgt");
    fs.mkdirSync(t3);
    const opId = `project:bind:${p3.id}:2:2`;
    await r2.cProj((st) => {
      st.bindings[p3.id] = { operationId: opId, deviceId: "remote", workspaceDir: t3, revision: 2, grantRevision: 2 };
    });
    await r2.env.authorizeProjectDirectory("remote", { projectId: p3.id, path: t3, operationId: opId, revision: 2 });
    r2.env.online = false;
    expect(await r2.projects.remove(p3.id)).toMatchObject({ cleanupPending: true });
    const pd = await r2.pSnap();
    expect([pd?.bindings[p3.id], Boolean(pd?.cleanup[`local:${p3.id}`]), Boolean(pd?.cleanup[`remote:${p3.id}`])]).toEqual([undefined, true, true]);
    r2.env.online = true;
    await r2.projects.reconcileDevice("remote");
    await r2.projects.reconcileDevice("local");
    expect([f.env.grants.has(`local:${p3.id}`), f.env.grants.has(`remote:${p3.id}`)]).toEqual([false, false]);
  });

  it("retries cancellations, avoids remove/ensureAuthorized deadlock & preserves newer cancelId", async () => {
    const failAbort = vi.fn(async () => {
      throw new Error("abort err");
    });
    const f = await projFx({ stopTicket: failAbort });
    const a = await f.project("a");
    const { record } = await f.topic("live", a.id);
    const ord = await f.topic("ord");
    await f.cState((st) => {
      st.tickets.RUN = mkTicket("RUN", { projectId: a.id, originTopicId: record.id });
      const o = mkTicket("ORD", { originTopicId: ord.record.id, status: "stopped", cleanupPending: true });
      delete o.projectId;
      st.tickets.ORD = o;
      st.topics![ord.record.id]!.deletedAt = Date.now();
    });
    await f.cProj((st) => {
      st.cancellations.ORD = { reason: "会话已删除", requestedAt: Date.now() };
    });
    f.env.online = false;
    await expect(f.projects.remove(a.id, { stopTasks: true })).rejects.toThrow("abort err");
    await expect(f.projects.reconcileCancellations()).rejects.toThrow("abort err");
    await f.h.close(BG);

    const okAbort = vi.fn(async () => undefined);
    const r = await projFx({ dir: f.dir, env: f.env, stopTicket: okAbort });
    await r.projects.reconcileDevice("local");
    expect(okAbort).toHaveBeenCalledWith("RUN", "项目已删除");
    expect(okAbort).toHaveBeenCalledWith("ORD", "会话已删除");
    const n0 = okAbort.mock.calls.length;
    await r.projects.reconcileCancellations();
    expect(okAbort.mock.calls.length).toBe(n0);

    let tail: Promise<unknown> = Promise.resolve();
    const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = tail.then(fn, fn);
      tail = next.then(() => undefined, () => undefined);
      return next;
    };
    const stopWait = deferred();
    const events: string[] = [];
    const d = await projFx({
      stopTicket: async (id) => {
        stopWait.resolve();
        await withLock(async () => {
          events.push(`stopped:${id}`);
        });
      },
    });
    const proj = await d.project("interleave");
    const t = await d.topic("l", proj.id);
    await d.cState((st) => {
      st.tickets.S1 = mkTicket("S1", {
        projectId: proj.id, originTopicId: t.record.id, status: "ready",
        workspaceStaging: { mode: "staged", stagedDiff: { hasChanges: true, added: ["a.txt"], modified: [], deleted: [] } },
      });
    });
    const acquired = deferred();
    const lockGate = deferred();
    const apply = withLock(async () => {
      acquired.resolve();
      await lockGate.promise;
      await d.projects.ensureAuthorized(proj.id, BG);
    });
    await acquired.promise;
    const rem = d.projects.remove(proj.id, { stopTasks: true }, BG);
    await stopWait.promise;
    lockGate.resolve();
    await expect(apply).rejects.toMatchObject({ code: "project_not_found" });
    expect([(await rem).deleted, events]).toEqual([proj.id, ["stopped:S1"]]);

    let ref!: Awaited<ReturnType<typeof projFx>>;
    const c = await projFx({
      stopTicket: async (id) => {
        await ref.cProj((st) => {
          st.cancellations[id] = { reason: "新", requestedAt: Date.now() + 1000, cancellationId: "newer" };
        });
      },
    });
    ref = c;
    await c.cProj((st) => {
      st.cancellations["T-R"] = { reason: "旧", requestedAt: 100, cancellationId: "older" };
    });
    await c.projects.reconcileCancellations(BG);
    expect((await c.pSnap())?.cancellations["T-R"]?.cancellationId).toBe("newer");
  });

  it("searches history past pagination, fences dir changes/caps & blocks non-main tools", async () => {
    const f = await projFx();
    const a = await f.project("a");
    const b = await f.project("b");
    const same = await f.topic("same", a.id);
    const other = await f.topic("other", b.id);
    const del = await f.topic("del", a.id);
    await f.writeMsg(same.conv, "pi.user", "needle shared fact");
    await f.writeMsg(same.conv, "pi.system", "needle system");
    await f.writeMsg(other.conv, "pi.user", "needle other");
    await f.writeMsg(del.conv, "pi.user", "needle del");
    for (let i = 0; i < 125; i++) await f.writeMsg(same.conv, "pi.user", `fill ${i}`);
    const newer: string[] = [];
    for (let i = 0; i < 21; i++) newer.push((await f.topic(`n${i}`, a.id)).record.id);
    await f.cState((st) => {
      st.topics![del.record.id]!.deletedAt = Date.now();
      st.topics![same.record.id]!.updatedAt = 1;
      newer.forEach((id, i) => {
        st.topics![id]!.updatedAt = 100 + i;
      });
    });
    expect(await f.projects.searchHistory(a.id, "needle"))
      .toEqual([expect.objectContaining({ topicId: same.record.id, role: "user", excerpt: "needle shared fact" })]);
    for (let i = 0; i < 25; i++) await f.writeMsg(same.conv, "pi.user", `bounded ${i}`);
    expect(await f.projects.searchHistory(a.id, "bounded")).toHaveLength(20);

    fs.renameSync(a.workspaceDir, `${a.workspaceDir}-orig`);
    fs.mkdirSync(a.workspaceDir);
    await expect(f.projects.ensureAuthorized(a.id)).rejects.toMatchObject({ code: "project_directory_changed" });
    expect(await f.view(a.id)).toMatchObject({ availability: "unavailable", error: expect.stringContaining("目录身份") });
    const reb = await f.projects.patch(a.id, { workspaceDir: a.workspaceDir, expectedRevision: a.revision });
    expect([reb.directoryId !== a.directoryId, reb.availability]).toEqual([true, "ready"]);

    const reg = new ProjectDirectoryRegistry({
      deviceId: "local",
      filePath: path.join(f.dir, "ep", "g.json"),
      scratchRoot: path.join(f.dir, "es"),
    });
    const authSpy = vi.spyOn(f.env, "authorizeProjectDirectory").mockImplementation(async (_d, i) => reg.authorize(i));
    const real = await f.project("real-d");
    fs.renameSync(real.workspaceDir, `${real.workspaceDir}-mv`);
    await expect(f.projects.ensureAuthorized(real.id)).rejects.toMatchObject({ status: 409, code: "project_directory_unavailable" });
    const mv = await f.projects.patch(real.id, { workspaceDir: `${real.workspaceDir}-mv`, expectedRevision: real.revision });
    expect(mv.availability).toBe("ready");
    authSpy.mockRestore();

    const boom = new Error("storage failure");
    vi.spyOn(f.env, "authorizeProjectDirectory").mockRejectedValueOnce(boom);
    await expect(f.projects.ensureAuthorized(b.id)).rejects.toBe(boom);
    expect(await f.view(b.id)).toMatchObject({ availability: "unavailable", error: expect.stringContaining("storage failure") });

    f.env.capabilities = ["worker-isolation-unavailable"];
    expect(await f.view(a.id)).toMatchObject({ availability: "unavailable", error: expect.stringContaining("隔离") });
    f.env.capabilities = ["fs", "bash"];
    expect((await f.view(a.id))?.availability).toBe("unavailable");
    f.env.online = false;
    expect((await f.view(a.id))?.availability).toBe("offline");
    f.env.online = true;
    f.env.capabilities = ["worker-isolation"];

    for (const kind of ["worker", "subagent", "settings", "deleted"] as const) {
      const toolName = kind === "worker" ? "kulo_project_create" : "kulo_conversation_rename";
      const args = kind === "worker"
        ? { command_id: "forb", name: "forb", device_id: "local", workspace_dir: f.dir }
        : { title: "禁止改名" };
      f.scripted.setHandlers({ fallback: [toolTurn(toolName, args), textTurn("done")] });
      const c = await f.h.createConversation({
        ownership: { kind: "ownerless" },
        agent: { model: { provider: "pt", modelId: "m" }, extensions: [f.tools] },
      }, BG);
      const rec: TopicSummary = { id: `t-${c.id}`, conversationId: Number(c.id), title: "保留标题", createdAt: 1, updatedAt: 1 };
      await f.h.commit(async (tx) => {
        const st = await tx.doc(KuloStateDoc);
        if (kind !== "settings") {
          st.topics![rec.id] = { ...rec, ...(kind === "deleted" ? { deletedAt: 2 } : {}) };
          st.conversationToTopic![String(c.id)] = rec.id;
        }
        if (kind === "worker") st.conversationToTicket[String(c.id)] = "w";
        if (kind === "subagent") {
          st.conversationToSubagent ??= {};
          st.conversationToSubagent[String(c.id)] = "s";
        }
        await injectEventToolsInTx(tx, c.id, [toolName]);
      }, BG);
      await (await c.submit({ type: "input", content: "try" }, BG)).wait(BG);
      expect(JSON.stringify((await c.entries({}, 50, undefined, BG)).items.filter(ToolResultEntry.is))).toContain("只有主脑");
      const st = await f.snap();
      if (kind !== "settings") expect(st?.topics?.[rec.id]?.title).toBe("保留标题");
      expect(st?.topics?.root?.title).toBe("与 Kulo 对话");
    }
  });
});

describe("project HTTP, WS sync, offline boundaries & stop replay", () => {
  it("guards routes, syncs CRUD & guarded delete over WS, browses remote Env & rejects bad JSON", async () => {
    const f = await createHubFixture({
      http: true, prefix: "kulo-ph-", modelId: "p-http", enableLocalEnv: true,
      config: { envTokens: { remote: NODE_TOK }, workerEnvIds: ["remote"] },
    });
    const api = f.api!;
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/projects"], ["GET", "/api/projects/directories?deviceId=local"],
      ["POST", "/api/projects", { commandId: "u", name: "U", deviceId: "local", workspaceDir: f.dir }],
      ["PATCH", "/api/projects/m", { name: "U" }], ["DELETE", "/api/projects/m", {}],
      ["POST", "/api/topics", { title: "U", projectId: "m" }],
    ];
    for (const token of [null, NODE_TOK]) {
      for (const [m, p, b] of routes) expect((await api.request(m, p, { body: b, token })).status).toBe(401);
    }
    for (const b of [null, []]) {
      for (const [m, p] of [["POST", "/api/projects"], ["PATCH", "/api/projects/m"], ["DELETE", "/api/projects/m"], ["POST", "/api/topics"]]) {
        expect((await api.request(m, p, { body: b })).status).toBe(400);
      }
    }
    expect([(await api.get("/api/projects/directories")).status, (await api.post("/api/topics", { projectId: 123 })).status]).toEqual([400, 400]);

    const clients = await Promise.all([0, 1].map(() =>
      connectWsClient<HubToClientMessage>(f.server!.clientWsUrl, { token: HUB_TEST_ADMIN_TOKEN }),
    ));
    await Promise.all(clients.map((c) => c.waitForJson((m) => m.type === "hub.snapshot")));

    const wsDir = path.join(f.dir, "projects", "cr");
    const inp = { commandId: "hp", name: "HP", deviceId: "local", workspaceDir: wsDir, createDirectory: true };
    const cr = await api.post<{ project: ProjectView }>("/api/projects", inp);
    const proj = cr.data.project;
    expect([cr.status, fs.statSync(wsDir).isDirectory()]).toEqual([201, true]);
    expect((await api.post<{ project: ProjectView }>("/api/projects", inp)).data.project.id).toBe(proj.id);
    await Promise.all(clients.map((c) => c.waitForJson((m) => m.type === "hub.projects" && m.projects.some((x) => x.id === proj.id))));

    const ren = await api.patch<{ project: ProjectView }>(`/api/projects/${proj.id}`, { name: "Ren", expectedRevision: proj.revision });
    expect([ren.status, ren.data.project.revision > proj.revision]).toEqual([200, true]);
    expect((await api.patch(`/api/projects/${proj.id}`, { name: "Stale", expectedRevision: proj.revision })).status).toBe(409);

    const top = (await api.post<TopicSummary>("/api/topics", { title: "PT", projectId: proj.id })).data;
    await Promise.all(clients.map((c) => c.waitForJson((m) => m.type === "hub.topics" && m.topics.some((x) => x.id === top.id && x.projectId === proj.id))));

    const wrk = await f.hub.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "p-http" } } }, BG);
    const keep = path.join(wsDir, "keep.txt");
    fs.writeFileSync(keep, "survive");
    await f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-H"] = mkTicket("T-H", {
        status: "waiting", waiting: { reason: "user", since: Date.now() }, projectId: proj.id,
        directoryId: proj.directoryId, grantRevision: proj.grantRevision, workspaceDir: wsDir,
        workerConversationId: Number(wrk.id), originTopicId: top.id, originConversationId: top.conversationId,
      });
      st.conversationToTicket[String(wrk.id)] = "T-H";
    }, BG);
    const rej = await api.del(`/api/projects/${proj.id}`, {});
    expect([rej.status, (rej.data as { code: string }).code]).toEqual([409, "project_tasks_running"]);
    const marks = clients.map((c) => c.mark());
    expect((await api.del(`/api/projects/${proj.id}`, { stopTasks: true })).status).toBe(200);
    expect(fs.readFileSync(keep, "utf8")).toBe("survive");
    await Promise.all(clients.flatMap((c, i) => [
      c.waitForJson((m) => m.type === "hub.projects" && !m.projects.some((x) => x.id === proj.id), { after: marks[i] }),
      c.waitForJson((m) => m.type === "hub.topics" && !m.topics.some((x) => x.id === top.id), { after: marks[i] }),
    ]));

    const remParent = path.join(f.dir, "rem-p");
    const remDir = path.join(remParent, "ex");
    fs.mkdirSync(remDir, { recursive: true });
    fs.writeFileSync(path.join(remDir, "f.txt"), "rem");
    const remote = new KuloEnvAgent({ hubUrl: f.server!.envWsUrl, envId: "remote", rootDir: path.join(f.dir, "rem-rt"), authToken: NODE_TOK, reconnect: false });
    registerCleanup(() => remote.stop());
    await remote.start();
    const list = await api.get<ProjectDirectoryListing>(`/api/projects/directories?deviceId=remote&path=${encodeURIComponent(remParent)}`);
    expect(list.data).toMatchObject({ deviceId: "remote", entries: [{ name: "ex", path: remDir }] });
    const rc = await api.post<{ project: ProjectView }>("/api/projects", { commandId: "rp", name: "R", deviceId: "remote", workspaceDir: remDir });
    expect([rc.status, rc.data.project.deviceId]).toEqual([201, "remote"]);
    expect((await api.del(`/api/projects/${rc.data.project.id}`, {})).status).toBe(200);
    expect(fs.readFileSync(path.join(remDir, "f.txt"), "utf8")).toBe("rem");
  });

  it.each(["offline", "directory-unavailable"] as const)("keeps Hub tools usable when %s without leaking Hub files", async (mode) => {
    let queue: ReturnType<typeof textTurn>[] = [];
    const f = await createHubFixture({
      prefix: "kulo-po-", enableLocalEnv: true, modelId: "gpt-4o",
      respond: () => queue.shift() ?? textTurn("ok"),
    });
    const send = async (topicId: string, text: string, next = [textTurn("ok")]) => {
      queue = [...next];
      expect((await (await f.hub.sendUserMessage(text, { topicId })).wait(BG)).status).toBe("done");
    };
    const ws = path.join(f.dir, "proj");
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(f.localEnvRoot, "b.txt"), "HUB_CANARY");
    fs.writeFileSync(path.join(ws, "b.txt"), "proj-content");
    const proj = await f.hub.projects.create({ commandId: "cp", name: "U", deviceId: "local", workspaceDir: ws });
    const hist = await f.hub.createTopic("旧", BG, proj.id);
    const top = await f.hub.createTopic("管", BG, proj.id);
    const oth = await f.hub.createTopic("普", BG);
    await send(hist.id, "off-needle 保留");
    await send(oth.id, "off-needle other");

    if (mode === "offline") mockLocalOffline(f.hub);
    else {
      fs.renameSync(ws, `${ws}-mv`);
      await expect(f.hub.projects.ensureAuthorized(proj.id)).rejects.toMatchObject({ code: "project_directory_unavailable" });
    }
    const defEnv = vi.spyOn(f.hub.envManager, "createExecutionEnv");
    const prjEnv = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv");
    const auth = vi.spyOn(f.hub.envManager, "authorizeProjectDirectory");
    const queries = ["kulo_projects", "kulo_project_conversations", "kulo_project_history", "kulo_project_update"];
    await send(top.id, "查项目", [
      fauxAssistantMessage(queries.map((q) => fauxToolCall("tool_search", { query: q, limit: 3 })), { stopReason: "toolUse" }),
      toolTurn("kulo_projects", {}),
      toolTurn("kulo_project_conversations", { project_id: proj.id }),
      toolTurn("kulo_project_history", { project_id: proj.id, query: "off-needle" }),
      toolTurn("kulo_project_update", { project_id: proj.id, expected_revision: proj.revision, notes: `notes-${mode}` }),
      textTurn("done"),
    ]);
    const conv = (await f.hub.harness.conversation(top.conversationId as ConversationId, BG))!;
    const res = allToolResults(await conv.context(BG)).filter((r) => r.toolName !== "tool_search");
    expect(res.map((r) => r.toolName)).toEqual(queries);
    expect(res.every((r) => !r.isError)).toBe(true);
    expect(JSON.parse(toolResultText(res[0]))).toEqual([
      expect.objectContaining({ id: proj.id, availability: mode === "offline" ? "offline" : "unavailable" }),
    ]);
    expect(JSON.parse(toolResultText(res[2]))).toEqual([
      expect.objectContaining({ topicId: hist.id, excerpt: "off-needle 保留" }),
    ]);
    expect([
      (await f.hub.projects.get(proj.id)).notes,
      auth.mock.calls.length,
      defEnv.mock.calls.length,
      prjEnv.mock.calls.length,
    ]).toEqual([`notes-${mode}`, 0, 0, 0]);

    await send(top.id, "读文件", [toolTurn("read", { path: "b.txt" }), textTurn("不可用")]);
    const readRes = allToolResults(await conv.context(BG)).find((r) => r.toolName === "read")!;
    expect(readRes.isError).toBe(true);
    expect(toolResultText(readRes)).toContain(mode === "offline" ? "项目设备离线" : "项目目录不可用");
    expect(JSON.stringify(allToolResults(await conv.context(BG)))).not.toContain("HUB_CANARY");
    expect(auth).toHaveBeenCalledTimes(mode === "offline" ? 0 : 1);
  });

  it("replays interrupted topic-deletion & direct-stop cancellations across Hub restart", async () => {
    const f = await createHubFixture({ prefix: "kulo-ps-", enableLocalEnv: true, modelId: "gpt-4o" });
    const off = mockLocalOffline(f.hub);
    const t1 = await f.hub.createTopic("删会话", BG);
    const t2 = await f.hub.createTopic("直停", BG);
    const c1 = await f.hub.dispatchTicket({ commandId: "ow", title: "W1", goal: "g", scope: "s", envId: "local", originConversationId: t1.conversationId });
    const c2 = await f.hub.dispatchTicket({ commandId: "ds", title: "W2", goal: "g", scope: "s", envId: "local", originConversationId: t2.conversationId });
    await waitFor(async () => {
      const st = await f.hub.harness.snapshot(KuloStateDoc, BG);
      return [c1.id, c2.id].every((id) => st?.tickets[id]?.status === "waiting" && st.tickets[id]?.activeTaskId === undefined);
    });

    await expect(f.hub.deleteTopic(t1.id)).rejects.toMatchObject({ code: "topic_tasks_running" });
    const stopSpy = vi.spyOn(f.hub, "stopTicket").mockRejectedValueOnce(new Error("stop err"));
    await expect(f.hub.deleteTopic(t1.id, BG, { stopTasks: true })).rejects.toThrow("stop err");
    stopSpy.mockRestore();

    const child = await f.hub.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "openai", modelId: "gpt-4o" } },
    }, BG);
    const childId = `${c2.id}:S-01`;
    const before = await f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const tk = st.tickets[c2.id]!;
      tk.status = "running";
      tk.waiting = undefined;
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
    const origConv = f.hub.harness.conversation.bind(f.hub.harness);
    const convSpy = vi.spyOn(f.hub.harness, "conversation").mockImplementation(async (...args) => {
      const found = await origConv(...args);
      if (found && Number(args[0]) === before.wId) vi.spyOn(found, "abort").mockRejectedValueOnce(new Error("abort err"));
      return found;
    });
    await expect(f.hub.stopTicket(c2.id, "用户直接停止", BG, "ds-cmd")).rejects.toThrow("abort err");
    convSpy.mockRestore();
    expect((await f.hub.harness.snapshot(KuloStateDoc, BG))?.tickets[c2.id]).toMatchObject({
      status: "stopped", cleanupPending: true, runEpoch: before.epoch + 1,
    });

    await f.hub.close();
    off.mockRestore();
    const reopened = await openTestHub({
      models: f.models,
      config: {
        stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot,
        enableLocalEnv: true, authToken: HUB_TEST_ADMIN_TOKEN, watchdogMinutes: 0,
        memory: { enabled: false }, model: { defaultProvider: "openai", defaultModel: "gpt-4o", thinkingLevel: "off" },
      },
    });
    registerCleanup(() => reopened.close());
    const rec = (await reopened.harness.snapshot(KuloStateDoc, BG))!;
    expect(rec.tickets[c1.id]).toMatchObject({ status: "stopped", cleanupPending: false });
    expect(rec.tickets[c2.id]).toMatchObject({ status: "stopped", cleanupPending: false, stoppedReason: "用户直接停止" });
    expect([rec.subagents?.[childId]?.state, rec.slots.holders.includes(c2.id), rec.slots.writeHolders?.includes(c2.id)]).toEqual(["stopped", false, false]);
    expect((await reopened.harness.snapshot(KuloProjectsDoc, BG))?.cancellations).toEqual({});
    await expect(reopened.stopTicket(c2.id, "用户直接停止", BG, "ds-cmd")).resolves.toMatchObject({ status: "stopped" });
    await expect(reopened.steerTicket({ commandId: "late", ticketId: c1.id, text: "go" })).rejects.toThrow(/stopped|closed/i);
    expect(f.scripted!.calls).toHaveLength(0);
  });
});

describe("recent work context", () => {
  const mkProj = (id: string, patch: Partial<ProjectRecord> = {}): ProjectRecord => ({
    id, name: `项目 ${id}`, deviceId: "local", workspaceDir: `/p/${id}`, directoryId: id,
    revision: 1, grantRevision: 1, notes: `背景 ${id}`, createdAt: 1, updatedAt: 1, ...patch,
  });
  const rw = (
    tickets: Record<string, TicketRecord>,
    edit?: (s: KuloDurableState, p: KuloProjectsState) => void,
  ) => {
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
    const a = rw({
      own: mkTicket("own", { projectId: "p1", status: "waiting", waiting: { reason: "user", since: 9, detail: "确定颜色" } }),
      other: mkTicket("other", { projectId: "p2", originTopicId: "root", title: "私密内容" }),
    }, (s, p) => {
      s.topics!.root!.projectId = "p1";
      p.projects = { p1: mkProj("p1"), p2: mkProj("p2") };
    });
    expect(a.snap).toMatchObject({ enabled: true, projectId: "p1", topicId: "root" });
    expect([
      a.snap.content.includes("确定颜色"),
      a.snap.content.includes("背景 p1"),
      a.snap.content.includes("私密内容"),
    ]).toEqual([true, false, false]);
    a.state.topics!.root!.title = "111";
    a.projects.projects.p1!.notes = "NOTES_OUT";
    a.state.tickets.own!.latestReport = { state: "progress", summary: "PROG", at: 9 };
    expect(a.build()).toEqual(a.snap);
    for (const bad of ["当前话题", "当前会话背景", "项目背景"]) expect(a.snap.content).not.toContain(bad);

    const g = rw({
      act: mkTicket("act", { projectId: "p1", originTopicId: "arch" }),
      rdy: mkTicket("rdy", { status: "ready", latestReport: { state: "ready", summary: "方案", at: 10 } }),
      cls: mkTicket("cls", { status: "closed", title: "秘密" }),
      arR: mkTicket("arR", { status: "ready", originTopicId: "arch", title: "归档旧" }),
    }, (s, p) => {
      s.topics!.arch = { id: "arch", title: "旧", conversationId: 20, archived: true, createdAt: 1, updatedAt: 1 };
      p.projects.p1 = mkProj("p1");
    }).snap.content;
    expect([g.includes("act"), g.includes("ready_for_review"), g.includes("秘密"), g.includes("归档旧")]).toEqual([
      true, true, false, false,
    ]);

    const r = rw({ a: mkTicket("a"), b: mkTicket("b") });
    r.state.topics!.root!.updatedAt = 999999;
    r.state.tickets = { b: { ...r.state.tickets.b!, updatedAt: 900 }, a: { ...r.state.tickets.a!, updatedAt: 600 } };
    expect(r.build()).toEqual(r.snap);
    r.state.tickets.a!.status = "waiting";
    r.state.tickets.a!.waiting = { reason: "env", since: 1000, detail: "等待上线" };
    const r1 = r.build();
    expect([r1.content.includes("等待上线"), r1.revision !== r.snap.revision]).toEqual([true, true]);

    const del = rw({ sec: mkTicket("sec", { title: "其他秘密" }) }, (s, p) => {
      s.topics!.root!.projectId = "gone";
      p.projects.gone = mkProj("gone", { deletedAt: 10 });
      s.conversationToTicket["100"] = "sec";
    });
    expect([
      del.snap.content.includes("其他秘密"),
      del.snap.content.includes("The project linked to this conversation is unavailable"),
    ]).toEqual([false, true]);
    expect(del.build({ conversationId: 100 })).toMatchObject({ enabled: false, content: "" });
    del.state.topics!.root!.deletedAt = 11;
    expect(del.build()).toMatchObject({ enabled: false, content: "" });

    const lim = rw({ huge: mkTicket("huge", { title: "x".repeat(20000), scope: "y".repeat(20000), goal: "z".repeat(20000) }) });
    expect(lim.snap.content.length).toBeLessThanOrEqual(RECENT_WORK_LIMIT);
    expect(lim.build({ enabled: false })).toMatchObject({ enabled: false, content: "", revision: "disabled" });

    const pri = rw({
      running: mkTicket("running", { createdAt: 300 }),
      newer: mkTicket("newer", { createdAt: 400 }),
      waiting: mkTicket("waiting", { status: "waiting", waiting: { reason: "user", since: 1, detail: "WAIT_DEC" } }),
      ready: mkTicket("ready", { status: "ready", latestReport: { state: "ready", summary: "RDY_RES", at: 10 } }),
      blocked: mkTicket("blocked", { status: "blocked", latestReport: { state: "blocked", summary: "BLK_RSN", at: 20 } }),
      failed: mkTicket("failed", { status: "failed", createdAt: 500 }),
      closed: mkTicket("closed", { status: "closed" }),
    }, (s) => {
      for (const it of Object.values(s.tickets)) {
        it.title = "长标题".repeat(100);
        it.goal = "长目标".repeat(100);
      }
    });
    const pc = pri.snap.content;
    const rows = pc.split("\n").filter((l) => l.startsWith("- "));
    expect(rows).toHaveLength(RECENT_WORK_TICKET_LIMIT);
    expect(rows.map((l) => l.split(" · ")[0])).toEqual(["- blocked", "- waiting", "- ready", "- newer", "- running"]);
    for (const s of ["BLK_RSN", "WAIT_DEC", "RDY_RES", "1 additional ticket(s) in scope"]) expect(pc).toContain(s);
    expect([pc.includes("- closed"), pc.length <= RECENT_WORK_LIMIT]).toEqual([false, true]);
    pri.state.tickets = Object.fromEntries(Object.entries(pri.state.tickets).reverse());
    expect(pri.build().content).toBe(pc);

    const out = rw({
      a: mkTicket("a", { status: "ready", latestReport: { state: "ready", summary: "旧结果", at: 10 } }),
      b: mkTicket("b", { status: "failed", latestReport: { state: "failed", summary: "失败", at: 20 } }),
    });
    out.state.tickets.a!.updatedAt = 999;
    expect(out.build()).toEqual(out.snap);
    out.state.tickets.a!.latestReport!.summary = "新结果";
    expect(out.build().content).toContain("新结果");
    out.state.tickets.a!.status = "closed";
    expect(out.build().content).not.toContain("新结果");
    out.state.tickets.b!.status = "stopped";
    out.state.tickets.b!.stoppedReason = "用户取消";
    expect(out.build().content).toContain("用户取消");
  });
});
