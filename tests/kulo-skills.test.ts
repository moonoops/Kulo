import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { FileError, type BinaryReader, type DirReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { EnvManager } from "@kulo/env";
import type { ProjectRecord, SkillManageRequest, SkillSnapshot } from "@kulo/protocol";
import type { KuloProjects } from "../packages/hub/src/projects.js";
import { detectReactWorkspace as detReact, type SkillRuntimeContext as Rt } from "../packages/hub/src/skill-runtime.js";
import { stageProjectSkillSource } from "../packages/hub/src/skill-runtime.js";
import * as skillSources from "../packages/hub/src/skill-sources.js";
import { installSkillSource as instSrc, parseSkillSource as parseSrc, SkillSourceError } from "../packages/hub/src/skill-sources.js";
import { KuloSkills, KuloSkillsDoc, type KuloSkillsOptions } from "../packages/hub/src/skills.js";
import { createSkillToolsExtension, materializeSkill } from "../packages/hub/src/tools-capability-setup.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, createScriptedModels, extractSkillCatalog, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { autoCleanup, makeExecutable, registerCleanup, stubEnv, useTempDir, waitFor, writeFile, writeTree } from "./helpers/temp-env.js";

const reqSkills = createRequire(new URL("../packages/hub/package.json", import.meta.url));
const official = await import(pathToFileURL(reqSkills.resolve("skills")).href) as
  typeof import("../packages/hub/node_modules/skills/dist/index.mjs");
const jp = path.join;
const NODE_TOK = "skills-http-node-fixture-only";
const DA = "desktop-automation";
const BA = "browser-automation";
const IH = "interactive-html";
const FX = "fixture-skill";
const FX_P = `skills/${FX}`;
const SD = "skills/demo";
const PJ = "package.json";
const SK = "SKILL.md";
const SP = "/api/skills";
const INV = "invalid_skill";
const R19 = { dependencies: { react: "19" } };
const rtOf = (x: Partial<Rt> = {}): Rt => ({ capabilities: [], ...x });
const EMPTY_RT = rtOf();
const COMP_ALL: Rt = { platform: "win32", capabilities: ["agent-browser", "agent-desktop"], executionDomain: "computer" };
const GIT_URL = "https://fixture.invalid/repository.git";
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
const rejC = (p: Promise<unknown>, code: string) => rej(p, { code });
const rejS = (p: Promise<unknown>, status: number) => rej(p, { status });
const ok = <T>(value: T) => ({ ok: true as const, value });
const str = (v: unknown) => JSON.stringify(v);
const run = (cmd: string, a: string[], timeout?: number) =>
  execFileSync(cmd, a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout }).trim();

function writeSkill(parent: string, name = "sample", body = "Original.", extra = "") {
  const dir = jp(parent, name);
  const md = `---\nname: ${name}\ndescription: >-\n  Focused\n  workflow.\n${extra}metadata:\n  kulo-audiences: worker\n  kulo-dependencies: node\n---\n${body}\n`;
  writeFile(jp(dir, SK), md);
  return dir;
}

let cmdSeq = 0;
async function skFx(opts: { sqlite?: boolean; dir?: string; models?: ReturnType<typeof createModels>;
  ext?: ReturnType<typeof createSkillToolsExtension>; resolveLocalSource?: KuloSkillsOptions["resolveLocalSource"];
} = {}) {
  const dir = opts.dir ?? useTempDir("kulo-skills-");
  const st = opts.sqlite || opts.dir ? await openNodeSqliteStorage(jp(dir, "s.sqlite")) : new MemoryStorage();
  const reg = createRegistry();
  if (opts.ext) reg.install(opts.ext);
  const harness = await Harness.open(st, { models: opts.models ?? createModels(), registry: reg }, BG);
  const close = autoCleanup(() => harness.close(BG));
  const stateDir = jp(dir, "state");
  const changes: number[] = [];
  const skills = new KuloSkills({ harness, stateDir, resolveLocalSource: opts.resolveLocalSource, onChanged: () => void changes.push(1) });
  await skills.initialize();
  const mg = (action: SkillManageRequest["action"], x: Record<string, unknown> = {}) =>
    skills.manage({ action, commandId: `cmd-${++cmdSeq}`, ...x } as SkillManageRequest);
  const rd = (id: string, file = SK, aud: "chat" | "worker" | "settings" = "worker", ver?: string, rt?: Rt) =>
    skills.read(id, file, aud, ver, rt);
  const cat = async (aud: "chat" | "worker" | "settings", rt?: Rt) => (await skills.catalog(aud, rt)).map((s) => s.id);
  const tamper = (id: string, ver: string, rel: string, data: string | ((sz: number) => Buffer)) => {
    const p = jp(stateDir, "skills", "packages", id, ver, rel);
    fs.chmodSync(p, 0o600);
    fs.writeFileSync(p, typeof data === "function" ? data(fs.statSync(p).size) : data);
  };
  return { dir, stateDir, harness, skills, mg, rd, cat, tamper, changes, close };
}

function vEnv(win = false) {
  const ps = win ? path.win32 : path.posix;
  const root = win ? "C:\\Projects\\demo" : "/remote/demo";
  const ents = new Map<string, { kind: FileInfo["kind"]; bytes: Uint8Array; size: number; mtimeMs: number }>();
  const links = new Map<string, string>();
  const fails = new Map<string, FileError>();
  const opens: Array<{ path: string; noFollow?: boolean }> = [];
  const reads: Array<{ path: string; offset: number; length: number }> = [];
  const closes: Array<{ path: string; aborted: boolean }> = [];
  const listed: string[] = [];
  let onRead: (() => void) | undefined;
  let empty = false;
  const abs = (v: string) => ps.resolve(root, v);
  const addDir = (rel: string) => {
    const t = abs(rel);
    if (!ents.has(t)) {
      if (t !== root) addDir(ps.relative(root, ps.dirname(t)));
      ents.set(t, { kind: "directory", bytes: new Uint8Array(), size: 0, mtimeMs: 10 });
    }
    return t;
  };
  const addFile = (rel: string, data: string | Uint8Array = "r") => {
    const t = abs(rel);
    addDir(ps.relative(root, ps.dirname(t)));
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    ents.set(t, { kind: "file", bytes, size: bytes.length, mtimeMs: 10 });
    return t;
  };
  const addJson = (rel: string, v: unknown) => addFile(rel, str(v));
  const link = (rel: string, target = "/priv", asSymlink = true) => {
    const t = abs(rel);
    if (asSymlink) ents.get(t)!.kind = "symlink";
    links.set(t, target);
  };
  addDir(".");
  const info = (t: string): FileInfo => {
    const r = abs(t);
    if (fails.has(r)) throw fails.get(r)!;
    const e = ents.get(r);
    if (!e) throw new FileError("not_found", "missing", r);
    return { path: r, name: ps.basename(r), kind: e.kind, size: e.size, mtimeMs: e.mtimeMs };
  };
  const recClose = (t: string) => async (c?: { abortSignal?: AbortSignal }) =>
    void closes.push({ path: t, aborted: c?.abortSignal?.aborted ?? false });
  const env = { id: "remote-node", cwd: root, absolutePath: async (v: string) => ok(abs(v)),
    joinPath: async (parts: string[]) => ok(ps.join(...parts)), canonicalPath: async (v: string) => {
      const r = abs(v);
      const hit = [...links].find(([a]) => r === a || r.startsWith(`${a}${ps.sep}`));
      return ok(hit ? `${hit[1]}${r.slice(hit[0].length)}` : r);
    }, fileInfo: async (v: string) => {
      try {
        return ok(info(v));
      } catch (error) {
        return { ok: false as const, error: error as FileError };
      } }, openBinaryReader: async (v: string, o?: { noFollow?: boolean }) => {
      const t = abs(v);
      opens.push({ path: t, noFollow: o?.noFollow });
      return ok({ info: async () => ok(info(t)), read: async (offset, length) => {
          reads.push({ path: t, offset, length });
          onRead?.();
          return ok(empty ? new Uint8Array() : ents.get(t)!.bytes.subarray(offset, offset + length));
        }, close: recClose(t), } as BinaryReader);
    }, openDirReader: async (v: string) => {
      const t = abs(v);
      listed.push(t);
      const kids = [...ents.keys()].filter((k) => k !== t && ps.dirname(k) === t).sort();
      let off = 0;
      return ok({ next: async (n) => {
          const b = kids.slice(off, off + n);
          off += b.length;
          return ok({ entries: b.map(info), done: off >= kids.length });
        }, close: recClose(t), } as DirReader);
    }, flushDir: async () => ok(undefined), } as unknown as ExecutionEnv;
  return { env, root, ps, p: (rel: string) => ps.join(root, rel), ents, links, fails, opens, reads, closes, listed,
    addDir, addFile, addJson, link, onRead: (fn: () => void) => (onRead = fn), setEmpty: () => (empty = true),
  };
}

function stageFx(platform: "darwin" | "win32" = "darwin") {
  const dir = useTempDir("kulo-sk-env-");
  const v = vEnv(platform === "win32");
  const scratchRoot = platform === "win32" ? "C:\\Kulo\\scratch" : "/remote/scratch";
  const project: ProjectRecord = { id: "p1", name: "示例", deviceId: "remote-node", workspaceDir: v.root, directoryId: "d1",
    revision: 4, grantRevision: 6, notes: "", platform, scratchRoot, createdAt: 1, updatedAt: 1,
  };
  v.addFile(`${SD}/${SK}`, "---\nname: r-demo\ndescription: r\n---\nData.");
  v.addFile(`${SD}/references/details.md`, "remote ref");
  let pending = false;
  const desc = makeEnvDescriptor({ id: "remote-node", name: "R", platform, rootDir: "/rk", capabilities: ["worker-isolation"] });
  const manager = { getEnvDescriptor: vi.fn(() => desc), createWorkerExecutionEnv: vi.fn(() => v.env),
    releaseWorkerExecutionEnv: vi.fn(async () => ({ cleanupPending: pending })), };
  const projects = { ensureAuthorized: vi.fn(async () => ({ ...project })), get: vi.fn(async () => ({ ...project })) };
  const opts = { stateDir: dir, projects: projects as unknown as KuloProjects, envManager: manager as unknown as EnvManager };
  const stDirs = () => (fs.existsSync(jp(dir, "skill-source-staging")) ? fs.readdirSync(jp(dir, "skill-source-staging")) : []);
  return { ...v, dir, scratchRoot, project, manager, projects, stDirs,
    stage: (s = `project://p1/${SD}`) => stageProjectSkillSource(opts, s), setPending: () => (pending = true),
  };
}

const git = (d: string, ...a: string[]) => run("git", ["-C", d, ...a]);
function commit(d: string) {
  git(d, "add", ".");
  git(d, "-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-qm", "f");
}
function mkShim(dir: string, code: string) {
  makeExecutable(dir, "git", `#!${process.execPath}\n${code}\n`);
  return dir;
}
function gitRepo(sub = false) {
  const root = useTempDir("kulo-git-");
  const [stage, repo] = [jp(root, "staging"), jp(root, "repo")];
  fs.mkdirSync(stage);
  fs.mkdirSync(repo);
  const realGit = run("which", ["git"]);
  git(repo, "init", "-q", "--initial-branch=main");
  writeSkill(jp(repo, "skills"), FX, "Use fixture.");
  if (sub) {
    const priv = jp(root, "priv");
    writeFile(jp(priv, "s.txt"), "p");
    git(priv, "init", "-q");
    commit(priv);
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", priv, `${FX_P}/nested`);
  }
  commit(repo);
  const sha = git(repo, "rev-parse", "HEAD");
  const log = jp(root, "cmds.jsonl");
  const bin = mkShim(jp(root, "bin"), [
    "const fs=require('node:fs'),cp=require('node:child_process'),a=process.argv.slice(2);",
    `fs.appendFileSync(${str(log)},JSON.stringify({args:a,home:process.env.HOME})+'\\n');`,
    `const i=a.findIndex(x=>x===${str(GIT_URL)}||x==='https://github.com/kulo-fixture/repository.git');`,
    `if(a.includes('clone')&&i>=0)a[i]=${str(repo)};`,
    `process.exit(cp.spawnSync(${str(realGit)},a,{env:process.env,stdio:'inherit'}).status??1);`,].join("\n"));
  return { root, stage, repo, sha, bin, log };
}

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("managed skills, presets & direct HTTP", () => {
  it("bounds skill descriptions by the selected model's window and the 5k cap without hiding names", async () => {
    let skills!: KuloSkills;
    const windows = new Map([["small", 8_000], ["large", 500_000]]);
    const ext = createSkillToolsExtension({
      get: () => skills, audience: () => "chat", contextWindow: ({ modelId }) => windows.get(modelId),
    });
    const f = await skFx({ ext });
    skills = f.skills;
    const seed = (await f.skills.catalog("chat"))[0]!;
    const catalog = Array.from({ length: 40 }, (_, index) => ({
      ...seed, id: `id-${index}`, name: `Skill ${index}`, description: '测"\n'.repeat(20),
    }));
    vi.spyOn(f.skills, "catalog").mockResolvedValue(catalog);
    const root = await f.harness.root(BG, { agent: { extensions: [ext] } });
    const agent = await root.agent(BG);
    const api = { conversationId: root.id, shown: {}, env: undefined, read: f.harness };
    await expect(ext.renderSkills({ ...api, agent: { ...agent, tools: [] } }, BG)).resolves.toBe("");
    expect(f.skills.catalog).not.toHaveBeenCalled();
    for (const [modelId, cap] of [["small", 160], ["large", 5_000]] as const) {
      const rendered = await ext.renderSkills({
        ...api, agent: { ...agent, model: { provider: "openai", modelId } },
      }, BG);
      const rows = rendered.split("\n").slice(1).map(line => JSON.parse(line));
      expect(rows.map(({ id, name, version }) => [id, name, version]))
        .toEqual(catalog.map(({ id, name, version }) => [id, name, version]));
      const cost = Buffer.byteLength(',"description":' + str(catalog[0]!.description));
      const described = rows.filter(row => row.description !== undefined);
      expect(described).toHaveLength(Math.floor(cap / cost));
      expect(described.every(row => row.description === catalog[0]!.description)).toBe(true);
    }
  });

  it("ranks successful reads with a 30-day half-life using the conversation's own history", async () => {
    const day = 86_400_000, start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const read = (id: string) => toolTurn("kulo_skill_read", { id });
    const script = createScriptedModels({ modelId: "rank", fallback: [
      read(IH), read(IH), textTurn("first"), read(BA), textTurn("second"), read(DA),
      toolTurn("kulo_skill_read", { id: BA, resource: "missing.md" }), textTurn("third"),
    ] });
    let skills!: KuloSkills;
    const ext = createSkillToolsExtension({
      get: () => skills, audience: () => "worker", runtimeContext: async () => COMP_ALL,
      contextWindow: ({ modelId }) => script.models.getModel("openai", modelId)?.contextWindow,
    });
    const f = await skFx({ ext, models: script.models });
    skills = f.skills;
    const agent = { model: { provider: "openai", modelId: "rank" }, extensions: [ext] };
    const root = await f.harness.root(BG, { agent });
    const rank = async (elapsed: number) => {
      clock.mockReturnValue(start + elapsed * day);
      await root.submit({ type: "input", content: "Read." }, BG);
      await root.waitForIdle(BG);
      return extractSkillCatalog(script.calls.at(-1)!.ctx).split("\n")
        .filter(line => line.startsWith("{")).map(line => JSON.parse(line).id);
    };
    expect((await rank(0))[0]).toBe(IH);
    expect((await rank(29)).slice(0, 2)).toEqual([IH, BA]);
    expect((await rank(31)).slice(0, 3)).toEqual([DA, IH, BA]);
    const other = await f.harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BG);
    await other.submit({ type: "input", content: "Another context." }, BG);
    await other.waitForIdle(BG);
    const first = extractSkillCatalog(script.calls.at(-1)!.ctx).split("\n").find(line => line.startsWith("{"));
    expect(JSON.parse(first!).id).toBe((await f.cat("worker", COMP_ALL))[0]);
  });

  it("advances the skill revocation watermark only when a grant or catalog entry is withdrawn", async () => {
    const f = await skFx();
    const rev = async () => (await f.harness.snapshot(KuloSkillsDoc, BG))?.revocationRevision ?? 0;
    const start = await rev();
    const added = await f.mg("import", { source: writeSkill(f.dir) });
    const id = added.skills.find(item => item.source === "local")!.id;
    await f.mg("enable", { id, audiences: ["chat", "worker"] });
    expect(await rev()).toBe(start);
    const narrowed = await f.mg("enable", { id, audiences: ["chat"] });
    expect(await rev()).toBe(narrowed.revision);
    const disabled = await f.mg("disable", { id });
    await f.mg("enable", { id });
    expect(await rev()).toBe(disabled.revision);
    writeSkill(f.dir, "sample", "Manual only.", "disable-model-invocation: true\n");
    await f.skills.recordSyncedAgents([id], ["codex"]);
    expect((await f.skills.snapshot()).skills.find(s => s.id === id)?.syncedAgents).toEqual(["codex"]);
    const manual = await f.mg("update", { id });
    expect(manual.skills.find(s => s.id === id)?.syncedAgents).toEqual(["codex"]);
    expect(await rev()).toBe(manual.revision);
    await f.skills.recordSyncedAgents([id], ["claude-code"]);
    const rolled = await f.mg("rollback", { id });
    expect(rolled.skills.find(s => s.id === id)?.syncedAgents).toEqual(["claude-code", "codex"]);
    expect((await f.skills.describe(id, "chat")).syncedAgents).toEqual(["claude-code", "codex"]);
    expect(await rev()).toBe(manual.revision);
    const removed = await f.mg("remove", { id });
    expect(await rev()).toBe(removed.revision);
  });

  it("enforces offline init, presets, runtime gates, snapshot integrity & legacy repair", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const f = await skFx();
    const { skills: sk, mg, rd, cat } = f;
    expect([fetchSpy.mock.calls.length, (await sk.snapshot()).skills.map((s) => s.id)]).toEqual([0, ["genui-cards", IH]]);
    expect([await cat("settings"), await cat("worker", EMPTY_RT)]).toEqual([["genui-cards"], ["diagram-design", IH]]);
    expect(await sk.readSystemGuide("capability-setup")).toContain("kulo_capability_configure");
    await rejS(rd("capability-setup", SK, "chat"), 404);
    for (const [a, id] of [["disable", "image-generation"], ["disable", BA], ["remove", "genui-cards"]] as const) {
      await rejC(mg(a, { id }), "builtin_skill_managed");
    }

    const comp = await cat("worker", COMP_ALL);
    expect(comp).toEqual(expect.arrayContaining([BA, DA, IH]));
    for (const h of ["image-generation", "video-generation", "android-automation"]) expect(comp).not.toContain(h);
    const refs = [[BA, SK, "kulo_browser"], [DA, "references/macos.md", "Accessibility (AX)"],
      [DA, "references/linux.md", "AT-SPI"], [DA, "references/windows.md", "UI Automation"], [DA, "PROVENANCE.json", "agent-desktop"],
    ] as const;
    for (const [id, file, txt] of refs) expect(await rd(id, file, "worker", undefined, COMP_ALL)).toContain(txt);

    const andRt = rtOf({ executionDomain: "android", androidAvailable: true });
    const gates: Array<["chat" | "worker" | "settings", Rt, string, string]> = [
      ["chat", rtOf({ mediaKinds: ["image"] }), "image-generation", "kulo_generate_image"],
      ["worker", andRt, "android-automation", 'kulo_android(action="screen"'],
      ["settings", rtOf({ customizationEnabled: true }), "kulo-ui-customization", "HeroUI v3"],];
    for (const [aud, rt, id, txt] of gates) {
      expect(await cat(aud === "settings" ? "chat" : aud, rt)).toContain(id);
      const body = await rd(id, SK, aud, undefined, rt);
      expect(body).toContain(txt);
      expect(body).not.toMatch(/\b(kulo_wait|kulo_media_export|android_screen|android_handoff)\b/);
    }
    for (const id of [IH, "diagram-design"]) await rejC(rd(id, SK, "worker", undefined, andRt), "skill_context_denied");

    const ver = (await sk.describe(DA, "worker", undefined, COMP_ALL)).version;
    const exec = vi.fn();
    const deniedOps = [rd(DA, SK, "worker", ver, EMPTY_RT), sk.describe(DA, "worker", ver, EMPTY_RT),
      sk.resources(DA, "worker", ver, EMPTY_RT), sk.readBytes(DA, SK, "worker", ver), materializeSkill({
        get: () => sk, audience: () => "worker", runtimeContext: async () => EMPTY_RT,
        executionScope: async () => ({ scratchDir: "/s", assertActive: async () => {} }),
      }, { id: DA, version: ver }, { env: { exec } } as never, BG),];
    for (const op of deniedOps) await rejC(op, "skill_context_denied");
    expect(exec).not.toHaveBeenCalled();

    const extId = (await mg("import", { source: writeSkill(f.dir, DA, "Ext.") })).skills.find((s) => s.source === "local")!.id;
    expect(await rd(extId, SK, "worker", undefined, EMPTY_RT)).toContain("Ext.");

    await mg("disable", { id: IH });
    await rejS(sk.read(IH), 403);
    const baseRec = { description: "o", source: "builtin" as const, version: "0".repeat(64), enabled: true,
      audiences: ["worker" as const], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
    };
    await f.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSkillsDoc);
      for (const id of ["capability-setup", "desktop-macos", "vercel-react-best-practices"]) {
        doc.skills[id] = { record: { id, name: id, ...baseRec }, versions: {}, order: [] };
      }
      doc.skills[DA]!.record.enabled = false;
    }, BG);
    const spy = vi.spyOn(skillSources, "installSkillSource");
    const re = new KuloSkills({ harness: f.harness, stateDir: f.stateDir });
    await re.initialize();
    expect([spy.mock.calls.length, (await re.snapshot()).skills.find((s) => s.id === IH)?.enabled]).toEqual([0, false]);
    expect((await re.catalog("worker", { platform: "darwin", capabilities: ["agent-desktop"] })).map((s) => s.id)).toContain(DA);
    f.tamper(DA, ver, "references/windows.md", "Bad");
    await rejC(re.initialize(), "skill_snapshot_changed");
  });

  it("manages versions, security, HTTP /api/skills, project:// & Pi extension loop", async () => {
    const f = await skFx({ sqlite: true });
    const { skills: sk, mg, rd, cat } = f;
    const src = writeSkill(f.dir);
    writeTree(src, { "references/g.md": "V1", "scripts/r.sh": ["#!/bin/sh\nexit 0\n", 0o755] });
    const req = { source: src, commandId: "i1", expectedRevision: (await sk.snapshot()).revision };
    const imp = await mg("import", req);
    const rec0 = imp.skills.find((s) => s.source === "local")!;
    expect([rec0.description, rec0.dependencies, rec0.audiences]).toEqual(["Focused workflow.", ["node"], ["worker"]]);
    expect((await sk.resources(rec0.id, "worker")).find((r) => r.path === "scripts/r.sh")?.executable).toBe(true);
    fs.writeFileSync(jp(src, "references", "g.md"), "Changed");
    expect([await rd(rec0.id, "references/g.md"), (await mg("import", req)).revision, f.changes.length]).toEqual(["V1", imp.revision, 1]);
    await rejC(mg("import", { ...req, audiences: ["chat"] }), "skill_command_conflict");
    await rejS(rd(rec0.id, SK, "settings"), 403);

    const mdPath = jp(src, SK);
    fs.writeFileSync(mdPath, fs.readFileSync(mdPath, "utf8").replace("Original", "Updated"));
    await mg("update", { id: rec0.id, expectedRevision: imp.revision });
    expect([await rd(rec0.id), await rd(rec0.id, SK, "worker", rec0.version)])
      .toEqual([expect.stringContaining("Updated"), expect.stringContaining("Original")]);
    fs.writeFileSync(mdPath, "---\nname: bad\n---\nNo desc");
    await rejC(mg("update", { id: rec0.id }), INV);
    expect((await mg("rollback", { id: rec0.id })).skills.find((s) => s.id === rec0.id)?.version).toBe(rec0.version);

    const man = writeSkill(f.dir, "manual", "Manual.", "disable-model-invocation: true\n");
    const mRec = (await mg("import", { source: man, commandId: "im" })).skills.find((s) => s.name === "manual")!;
    expect([(await cat("worker")).includes(mRec.id), (await rd(mRec.id)).includes("Manual.")]).toEqual([false, true]);

    for (const badP of ["../x.txt", "references\\x.txt"]) await rejS(rd(rec0.id, badP), 400);
    f.tamper(rec0.id, rec0.version, SK, (sz) => Buffer.alloc(sz, "Z"));
    await rejC(rd(rec0.id), "skill_resource_changed");
    await mg("remove", { id: rec0.id });
    await rejS(rd(rec0.id, SK, "worker", rec0.version), 404);

    const bad = writeSkill(f.dir, "bad");
    const badLocal: Array<[() => void, string, object]> = [
      [() => fs.symlinkSync(f.stateDir, jp(bad, "ln")), "ln", { code: INV }],
      [() => writeFile(jp(bad, ".env"), "A=1"), ".env", { code: INV }],
      [() => writeFile(jp(bad, "b.bin"), Buffer.alloc(4 * 1024 * 1024 + 1)), "b.bin", { status: 413 }],];
    for (const [prep, clean, err] of badLocal) {
      prep();
      await rej(mg("import", { source: bad }), err);
      fs.unlinkSync(jp(bad, clean));
    }
    for (const source of ["https://u:p@e.com/r", "git:file:///tmp/x"]) await rejS(mg("import", { source }), 400);
    const rv = (await sk.snapshot()).revision;
    const race = await Promise.allSettled([
      mg("disable", { id: "genui-cards", expectedRevision: rv }), mg("disable", { id: IH, expectedRevision: rv }),]);
    expect(race.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "skill_revision_conflict" } });

    await f.close();
    let dispCnt = 0;
    let body = "---\nname: ps\ndescription: P\n---\nV1.";
    const f2 = await skFx({ dir: f.dir, resolveLocalSource: async () => {
        const st = fs.mkdtempSync(jp(f.dir, "st-"));
        writeFile(jp(st, SK), body);
        return { directory: st, dispose: async () => {
            dispCnt++;
            fs.rmSync(st, { recursive: true, force: true });
          },
        };
      },
    });
    expect([(await f2.rd(mRec.id, SK, "worker", mRec.version)).includes("Manual."),
      (await f2.mg("import", { source: man, commandId: "im" })).revision,
    ]).toEqual([true, (await f2.skills.snapshot()).revision]);
    const pr = (await f2.mg("import", { source: "project://p1/skills/ps" })).skills.find((s) => s.name === "ps")!;
    body = body.replace("V1.", "V2.");
    await f2.mg("update", { id: pr.id });
    expect(await f2.rd(pr.id)).toContain("V2.");
    body = "bad";
    await rejC(f2.mg("update", { id: pr.id }), INV);
    await rejC(f2.mg("import", { source: "project://p1/../x" }), INV);
    expect(dispCnt).toBe(3);

    let rt: Rt = COMP_ALL;
    const reqs: TranscriptContext[] = [];
    const rec = (m: ReturnType<typeof textTurn>) => (c: TranscriptContext) => {
      reqs.push(c);
      return m;
    };
    const sc = createScriptedModels({ modelId: "m",
      fallback: [rec(toolTurn("kulo_skill_read", { id: DA, resource: "references/windows.md" })), rec(textTurn("1")), rec(textTurn("2"))],
    });
    let skRef!: KuloSkills;
    const ext = createSkillToolsExtension({ get: () => skRef, audience: () => "worker", runtimeContext: async () => rt });
    const pf = await skFx({ models: sc.models, ext });
    skRef = pf.skills;
    const conv = await pf.harness.root(BG, { agent: { model: { provider: "openai", modelId: "m" }, extensions: [ext], thinkingLevel: "off", maxTurns: 5 } });
    await conv.submit({ type: "input", content: "win" }, BG);
    await conv.waitForIdle(BG);
    const r0 = str(reqs[0]);
    expect([r0.includes(DA), r0.includes("# Windows Desktop"), str(reqs[1]).includes("UI Automation")]).toEqual([true, false, true]);
    rt = EMPTY_RT;
    await conv.submit({ type: "input", content: "next" }, BG);
    await conv.waitForIdle(BG);
    expect(extractSkillCatalog(reqs[2]!)).not.toContain(DA);

    const hf = await createHubFixture({ prefix: "kulo-skh-", http: true, config: { envTokens: { sn: NODE_TOK }, workerEnvIds: ["sn"], enableLocalEnv: false } });
    const api = hf.api!;
    const hSrc = writeSkill(hf.dir, "direct-demo", "Keep source.");
    const b0 = await hf.hub.skills.snapshot();
    const rev = (expectedRevision: number, commandId: string, x: Record<string, unknown> = {}) => ({ expectedRevision, commandId, ...x });
    for (const token of [null, NODE_TOK]) {
      expect([(await api.get(SP, { token })).status, (await api.post(`${SP}/import`, rev(b0.revision, "n", { source: hSrc }), { token })).status])
        .toEqual([401, 401]);
    }
    const hImp = await api.post<SkillSnapshot>(`${SP}/import`, rev(b0.revision, "hi", { source: hSrc }));
    const hs = hImp.data.skills.find((s) => s.name === "direct-demo")!;
    const hp = `${SP}/${hs.id}`;
    const chg = rev(hImp.data.revision, "he", { enabled: false, audiences: ["chat", "worker"] });
    const hEd = await api.patch<SkillSnapshot>(hp, chg);
    expect([(await api.patch<SkillSnapshot>(hp, chg)).data.revision,
      (await api.patch<{ code?: string }>(hp, { ...chg, commandId: "st" })).data.code,
      (await api.del<{ code?: string }>(hp, rev(hImp.data.revision, "sd"))).data.code,
    ]).toEqual([hEd.data.revision, "skill_revision_conflict", "skill_revision_conflict"]);
    const cur = hEd.data.revision;
    const val = rev(cur, "v", { enabled: true });
    const httpErrs: Array<[string, string, unknown, number]> = [
      ["PATCH", `${SP}/image-generation`, rev(cur, "h", { enabled: false }), 400],
      ["PATCH", `${SP}/capability-setup`, rev(cur, "s", { enabled: false }), 404],
      ["DELETE", `${SP}/genui-cards`, rev(cur, "b"), 400],
      ["DELETE", hp, val, 400], ["PATCH", `${SP}/%E0%A4`, val, 400], ["PATCH", `${SP}/a%2Fb`, val, 400], ["POST", hp, val, 404],
      ...[{ source: "/x" }, { action: "import" }, { expectedRevision: -1 }, { commandId: "" }, { enabled: "false" }, { audiences: ["admin"] }]
        .map((x): [string, string, unknown, number] => ["PATCH", hp, { ...val, ...x }, 400]),];
    for (const [m, p, body, status] of httpErrs) expect((await api.request(m, p, { body })).status).toBe(status);
    const hDel = await api.del<SkillSnapshot>(hp, rev(cur, "hd"));
    expect([hDel.status, hDel.data.skills.some((s) => s.id === hs.id), fs.readFileSync(jp(hSrc, SK), "utf8").includes("Keep source.")])
      .toEqual([200, false, true]);
  });
});

describe("skill runtime detection, remote staging & official sources", () => {
  it("detects React workspaces across real/virtual Envs, caps & error paths", async () => {
    const root = useTempDir("kulo-react-");
    const nEnv = new NodeExecutionEnv({ cwd: root });
    registerCleanup(() => nEnv.cleanup(BG));
    const pnpmWs = 'packages:\n  - "packages/*"\n';
    writeTree(root, { [PJ]: '{"private":true}', "pnpm-workspace.yaml": pnpmWs, [`packages/web/${PJ}`]: str(R19) });
    expect([await detReact(nEnv, BG), await detReact(undefined, BG)]).toEqual([true, false]);

    const runDet = async (spec: Record<string, unknown> | ((v: ReturnType<typeof vEnv>) => void) = {}, win = false) => {
      const v = vEnv(win);
      if (typeof spec === "function") spec(v);
      else for (const [k, d] of Object.entries(spec)) v.addFile(k, typeof d === "string" || d instanceof Uint8Array ? d : str(d));
      return { v, ok: await detReact(v.env, BG) };
    };
    for (const f of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const r = await runDet({ [PJ]: { [f]: { react: "^19" } } });
      expect([r.ok, r.v.opens.every((o) => o.noFollow)]).toEqual([true, true]);
    }
    const win = await runDet({ [PJ]: { private: true }, "pnpm-workspace.yaml": pnpmWs, [`packages/web/${PJ}`]: R19 }, true);
    expect([win.ok, win.v.opens.some((o) => o.path === "C:\\Projects\\demo\\packages\\web\\package.json")]).toEqual([true, true]);
    for (const ws of [["apps/*"], { packages: ["apps/*"] }]) {
      expect((await runDet({ [PJ]: { workspaces: ws }, [`apps/c/${PJ}`]: { devDependencies: { react: "19" } } })).ok).toBe(true);
    }
    const rec = await runDet({
      [PJ]: { workspaces: ["packages/**", "!packages/excluded/**"] },
      [`packages/excluded/p/${PJ}`]: R19, [`packages/ui/${PJ}`]: { peerDependencies: { react: ">=18" } }, });
    expect([rec.ok, rec.v.opens.some((o) => o.path.includes("/excluded/"))]).toEqual([true, false]);

    const falseSpecs: Array<Record<string, unknown> | ((v: ReturnType<typeof vEnv>) => void)> = [{}, (v) => {
        v.addJson(PJ, { workspaces: ["packages/*", "../x", "/x", "C:/x", "packages\\*", "packages//w"] });
        for (const p of ["other/r", "packages/node_modules", "packages/.hidden"]) v.addJson(`${p}/${PJ}`, R19);
        v.addDir("packages/linked");
        v.link("packages/linked");
      }, (v) => {
        v.addJson(PJ, R19);
        v.link(PJ, "/priv/p.json", false);
      }, { [PJ]: '{"dependencies":{"react":"19"}' }, { [PJ]: new Uint8Array([0xff, 0xfe]) },];
    for (const s of falseSpecs) expect((await runDet(s)).ok).toBe(false);
    const cap = await runDet((v) => {
      v.addJson(PJ, { workspaces: ["packages/*"] });
      for (let i = 0; i < 7; i++) v.addJson(`packages/p${i}/${PJ}`, { pad: "x".repeat(200_000), ...(i === 6 ? R19 : {}) });
    });
    expect([cap.ok, cap.v.reads.reduce((a, b) => a + b.length, 0) <= 1024 * 1024]).toEqual([false, true]);
    const many = await runDet((v) => {
      v.addJson(PJ, { workspaces: ["packages/**"] });
      for (let i = 0; i < 90; i++) v.addJson(`packages/p${String(i).padStart(3, "0")}/${PJ}`, { n: 1 });
      v.addJson(`packages/p999/${PJ}`, R19);
    });
    expect([many.ok, many.v.listed.length <= 65]).toEqual([false, true]);

    const err = vEnv();
    const mf = err.addJson(PJ, R19);
    err.fails.set(mf, new FileError("permission_denied", "no"));
    await rejC(detReact(err.env, BG), "permission_denied");
    err.fails.clear();
    err.onRead(() => void err.ents.get(mf)!.mtimeMs++);
    await rejC(detReact(err.env, BG), "skill_workspace_changed");
    err.onRead(() => {});
    err.setEmpty();
    await rejC(detReact(err.env, BG), "skill_workspace_read_failed");
    const ac = new AbortController();
    const ab = vEnv();
    ab.addJson(PJ, R19);
    ab.onRead(() => ac.abort(new Error("cancelled")));
    await expect(detReact(ab.env, withAbortSignal(ac.signal, BG))).rejects.toThrow("cancelled");
    expect(ab.closes).toEqual([{ path: ab.p(PJ), aborted: false }]);
  });

  it("stages remote project skills safely across platforms, limits & binding races", async () => {
    for (const plat of ["darwin", "win32"] as const) {
      const f = stageFx(plat);
      const st = await f.stage();
      const scr = f.manager.createWorkerExecutionEnv.mock.calls[0]![2]!.scratchDir!;
      expect([f.ps.dirname(scr), f.opens.every((o) => o.noFollow),
        fs.statSync(st.directory).mode & 0o077, fs.readFileSync(jp(st.directory, "references/details.md"), "utf8"),
      ]).toEqual([f.scratchRoot, true, 0, "remote ref"]);
      await st.dispose();
      await st.dispose();
      expect(f.stDirs()).toEqual([]);
    }

    const std = stageFx();
    std.addFile(`.agents/skills/std/${SK}`, "---\nname: std\ndescription: s\n---\nG");
    std.addFile(".agents/private-token", "secret");
    const sStd = await std.stage("project://p1/.agents/skills/std");
    expect(std.opens.map((o) => o.path)).not.toContain(std.p(".agents/private-token"));
    await sStd.dispose();

    const uF = stageFx();
    const badUrls = [
      ..."skills/../d skills/%2E%2E/d skills/%2fpriv /priv .priv/d .agents/bad/d skills/d?t=1".split(" ").map((x) => `project://p1/${x}`),
      "file:///x/skills/d",
    ];
    for (const u of badUrls) await rej(uF.stage(u), { status: expect.any(Number) });
    expect(uF.projects.ensureAuthorized).not.toHaveBeenCalled();

    type StageFn = (f: ReturnType<typeof stageFx>) => void;
    const mk = (code: string, ...fns: StageFn[]) => fns.map((fn): [StageFn, string] => [fn, code]);
    const errs: Array<[StageFn, string]> = [...mk("skill_source_denied",
        ...[".env", "credentials.json", "token.json", "private.key"].map((n): StageFn => (f) => f.addFile(`${SD}/${n}`, "p")),
        ...["skills", `${SD}/references`, `${SD}/references/details.md`].map((r): StageFn => (f) => f.link(r)),
        (f) => { f.ents.get(f.addFile(`${SD}/sock`))!.kind = "socket"; },), ...mk("skill_source_changed",
        (f) => f.onRead(() => void f.ents.get(f.p(`${SD}/${SK}`))!.mtimeMs++),
        (f) => f.link(`${SD}/${SK}`, "/priv/s", false),
        ...(["revision", "grantRevision", "deviceId", "directoryId"] as const).map((fld): StageFn => (f) => {
          let done = false;
          f.onRead(() => {
            if (done) return;
            done = true;
            if (fld === "revision" || fld === "grantRevision") f.project[fld]++;
            else f.project[fld] = "changed";
          });
        }), (f) => f.manager.releaseWorkerExecutionEnv.mockImplementation(async () => {
          f.project.grantRevision++;
          return { cleanupPending: false };
        }),), ...mk("skill_source_too_large",
        (f) => { f.ents.get(f.addFile(`${SD}/o.bin`))!.size = 4 * 1024 * 1024 + 1; },
        (f) => { for (let i = 0; i < 5; i++) f.addFile(`${SD}/p${i}.bin`, Buffer.alloc(4 * 1024 * 1024, i)); },
        (f) => { for (let i = 0; i < 512; i++) f.addFile(`${SD}/p${i}.txt`, "a"); },),
      [(f) => { f.project.scratchRoot = undefined; }, "skill_source_scratch_unavailable"],
      [(f) => f.setPending(), "skill_source_cleanup_pending"],];
    for (const [setup, code] of errs) {
      const f = stageFx();
      setup(f);
      await rejC(f.stage(), code);
      expect(f.stDirs()).toEqual([]);
    }

    const ch = stageFx();
    ch.addFile(`${SD}/big.bin`, Buffer.alloc(700_000, 1));
    const stC = await ch.stage();
    expect(ch.reads.filter((r) => r.path.endsWith("big.bin")).map(({ offset, length }) => [offset, length]))
      .toEqual([[0, 262_144], [262_144, 262_144], [524_288, 175_712]]);
    await stC.dispose();
  });

  it("parses/installs official local skills and isolates remote git clones", async () => {
    expect(parseSrc("https://github.com/example/skills/tree/main/skills/demo")).toMatchObject({ kind: "git", ref: "main", subpath: "skills/demo" });
    expect([parseSrc("example/skills@demo").skill, parseSrc("example/skills@v1.2.3").ref]).toEqual(["demo", undefined]);
    for (const p of ["skills", ".agents/skills", ".pi/skills"].map((x) => `project://p/${x}/d`)) {
      expect(parseSrc(p)).toMatchObject({ kind: "local", input: p });
    }
    const badSrcs = [
      "http://e.com/r.git", "file:///tmp/r", "ext::bad", "https://u:p@e.com/r.git",
      "https://e.com/r.git?t=s", "https://github.com/e/r#ref=m&path=../x", "project://p/.priv/d",
    ];
    for (const bad of badSrcs) expect(() => parseSrc(bad)).toThrow();
    for (const enc of ["@%zz", "#%zz", "@%E0%A4%A"]) expect(() => parseSrc(`example/skills${enc}`)).toThrow(SkillSourceError);

    const root = useTempDir("kulo-off-");
    const stDir = jp(root, "staging");
    fs.mkdirSync(stDir);
    const inst = (s: string, o: Record<string, unknown> = {}) => instSrc(parseSrc(s), { stagingDir: stDir, ...o });
    const src = writeSkill(root, FX, "Use.");
    makeExecutable(src, "scripts/r.sh", "#!/bin/sh\nexit 99\n");
    const api = { resolveSource: vi.fn(official.resolveSource), installSkills: vi.fn(official.installSkills) };
    const val = vi.fn();
    const res = await inst(src, { validateDirectory: val, localApi: api });
    expect([Boolean(fs.statSync(jp(res.directory, "scripts/r.sh")).mode & 0o111), val.mock.calls.length]).toEqual([true, 2]);
    expect(api.installSkills).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      agents: ["universal"], mode: "copy", telemetry: false, lockfile: false, symlinks: "reject", }));
    await res.dispose();
    expect(fs.readdirSync(stDir)).toEqual([]);

    const multi = jp(root, "multi");
    writeSkill(multi, "a");
    writeSkill(multi, "b");
    await rejC(inst(multi), "skill_selection_required");
    for (const b of [BA, DA]) {
      const r = await inst(path.resolve("packages/hub/skills", b));
      expect(fs.existsSync(jp(r.directory, "PROVENANCE.json"))).toBe(true);
      await r.dispose();
    }
    for (const s of [".env", "credentials.json", "private.key"]) {
      const d = writeSkill(root, `s-${s}`);
      writeFile(jp(d, s), "x");
      await rejC(inst(d), INV);
    }
    const ln = jp(root, "ln");
    fs.symlinkSync(src, ln, "dir");
    await rejC(inst(ln), INV);
    api.installSkills.mockResolvedValueOnce({ source: { input: src, type: "local", url: src }, installed: [], skipped: [],
      failed: [{ skill: FX, agent: "universal", code: "F", message: "f" }],
    });
    await rejC(inst(src, { localApi: api }), "skill_install_failed");
    const dispFn = vi.fn(async () => {});
    const resolveLocalSource = vi.fn(async () => ({ directory: src, dispose: dispFn }));
    await (await inst("project://p/skills/d", { resolveLocalSource })).dispose();
    const badVal = () => {
      throw new Error("rev");
    };
    await expect(inst("project://p/skills/d", { resolveLocalSource, validateDirectory: badVal })).rejects.toThrow("rev");
    expect(dispFn).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === "win32")("isolates remote git clones, hooks, smudge, tags, timeout, cancel & orphans", async () => {
    const f = gitRepo();
    const withBin = (b: string, x: Record<string, string> = {}) => stubEnv({ PATH: `${b}${path.delimiter}${process.env.PATH}`, ...x });
    const instG = (u: string, stagingDir: string, x: Record<string, unknown> = {}) => instSrc(parseSrc(u), { stagingDir, ...x });
    const modUrl = pathToFileURL(path.resolve("packages/hub/src/skill-sources.ts")).href;
    const tsxArgs = (body: string, arg: string) => ["--import", "tsx", "--input-type=module", "-e",
      `import {parseSkillSource,installSkillSource} from ${str(modUrl)}; ${body}`, arg,];
    withBin(f.bin);
    const pHome = process.env.HOME;
    const r1 = await instG(`${GIT_URL}#ref=main&path=${FX_P}`, f.stage);
    const logLines = fs.readFileSync(f.log, "utf8").trim().split("\n");
    expect([r1.commit, logLines.every((l) => JSON.parse(l).home !== pHome)]).toEqual([f.sha, true]);
    await r1.dispose();

    const tsxOut = run(process.execPath, tsxArgs(
      `const r=await installSkillSource(parseSkillSource('${GIT_URL}#path=${FX_P}'),{stagingDir:process.argv[1],timeoutMs:5000}); console.log(r.commit); await r.dispose();`,
      f.stage,), 10_000);
    expect(tsxOut).toBe(f.sha);

    writeSkill(jp(f.repo, "skills"), "second-skill");
    commit(f.repo);
    git(f.repo, "tag", "v1.2.3");
    const tagSt = useTempDir("kulo-tag-");
    stubEnv({ TMPDIR: f.root });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    for (const suf of ["v1.2.3", FX]) {
      const h = await official.resolveSource(parseSrc(`kulo-fixture/repository@${suf}`).input, { cwd: tagSt, fullDepth: true });
      try {
        expect(h.source.ref).toBe(suf === "v1.2.3" ? "v1.2.3" : undefined);
        const inst = await official.installSkills(h, { cwd: tagSt, agents: ["universal"], mode: "copy", lockfile: false, telemetry: false });
        expect(inst.installed.map((x) => x.skill).sort()).toEqual(suf === "v1.2.3" ? [FX, "second-skill"] : [FX]);
      } finally {
        await h.dispose();
      }
    }

    const withCfg = (r: ReturnType<typeof gitRepo>, rel: string, shBody: (m: string) => string, cfgBody: (s: string) => string) => {
      const mark = jp(r.root, "mark");
      const sh = makeExecutable(r.root, rel, shBody(mark));
      const cfg = jp(r.root, "gc");
      writeFile(cfg, cfgBody(sh));
      withBin(r.bin, { GIT_CONFIG_GLOBAL: cfg });
      return mark;
    };
    const sub = gitRepo(true);
    const hMark = withCfg(sub, "hooks/post-checkout", (m) => `#!/bin/sh\ntouch '${m}'\n`, (s) => `[core]\n hooksPath = ${path.dirname(s)}\n`);
    await rejC(instG(`${GIT_URL}#ref=main&path=${FX_P}`, sub.stage), INV);
    expect([fs.existsSync(hMark), fs.readdirSync(sub.stage)]).toEqual([false, []]);

    const sm = gitRepo();
    writeFile(jp(sm.repo, ".gitattributes"), "*.md filter=kf\n");
    commit(sm.repo);
    const smM = withCfg(sm, "sm.sh", (m) => `#!/bin/sh\ntouch '${m}'\ncat\n`, (s) => `[filter "kf"]\n smudge = ${s}\n`);
    const rSm = await instG(`${GIT_URL}#path=${FX_P}`, sm.stage);
    expect(fs.existsSync(smM)).toBe(false);
    await rSm.dispose();

    const started = jp(f.root, "started");
    withBin(mkShim(jp(f.root, "slow"), `if(process.argv.includes('rev-parse'))process.exit(1);require('node:fs').writeFileSync(${str(started)},'1');setTimeout(()=>process.exit(0),30000);`));
    await rejC(instG(GIT_URL, f.stage, { timeoutMs: 100 }), "skill_source_timeout");
    fs.rmSync(started, { force: true });
    const ac = new AbortController();
    const pend = instG(GIT_URL, f.stage, { signal: ac.signal }).catch((e) => e);
    await waitFor(() => fs.existsSync(started), 3_000);
    ac.abort();
    expect(await pend).toMatchObject({ code: "skill_source_cancelled" });

    const pidFile = jp(f.root, "pids.json");
    const orphBin = mkShim(jp(f.root, "orph"), `if(process.argv.includes('rev-parse'))process.exit(1);require('node:fs').writeFileSync(${str(pidFile)},JSON.stringify({git:process.pid,worker:process.ppid}));setInterval(()=>{},1000);`);
    const orphStage = useTempDir("kulo-orph-");
    const child = spawn(process.execPath, tsxArgs(
      `try{await installSkillSource(parseSkillSource('${GIT_URL}'),{stagingDir:process.argv[1],timeoutMs:30000});}catch{process.exitCode=1;}`,
      orphStage,), { env: { ...process.env, PATH: `${orphBin}${path.delimiter}${process.env.PATH}` }, stdio: "ignore" });
    const closed = once(child, "close");
    const alive = (pid: number) => {
      try {
        return !/^Z/u.test(run("/bin/ps", ["-p", String(pid), "-o", "stat="]));
      } catch {
        return false;
      }
    };
    try {
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trimEnd().endsWith("}"), 5_000);
      const pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { worker: number; git: number };
      child.kill("SIGKILL");
      await closed;
      await waitFor(() => !alive(pids.worker) && !alive(pids.git) && fs.readdirSync(orphStage).length === 0, 3_000);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  });
});
