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
import type { ProjectRecord, SkillSnapshot } from "@kulo/protocol";
import type { KuloProjects } from "../packages/hub/src/projects.js";
import { detectReactWorkspace, type SkillRuntimeContext } from "../packages/hub/src/skill-runtime.js";
import { stageProjectSkillSource } from "../packages/hub/src/skill-source-env.js";
import * as skillSources from "../packages/hub/src/skill-sources.js";
import { installSkillSource, parseSkillSource, SkillSourceError } from "../packages/hub/src/skill-sources.js";
import { KuloSkills, KuloSkillsDoc } from "../packages/hub/src/skills.js";
import { createSkillToolsExtension, materializeSkill } from "../packages/hub/src/tools-skills.js";
import { createHubFixture, createScriptedModels, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const reqSkills = createRequire(new URL("../packages/hub/package.json", import.meta.url));
const official = await import(pathToFileURL(reqSkills.resolve("skills")).href) as
  typeof import("../packages/hub/node_modules/skills/dist/index.mjs");
const NODE_TOK = "skills-http-node-fixture-only";
const COMP_ALL: SkillRuntimeContext = { platform: "win32", capabilities: ["agent-browser", "agent-desktop"], executionDomain: "computer" };
const EMPTY_RT: SkillRuntimeContext = { capabilities: [] };
const GIT_URL = "https://fixture.invalid/repository.git";
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);

function writeSkill(parent: string, name = "sample", body = "Original.", extra = "") {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const md = `---\nname: ${name}\ndescription: >-\n  Focused\n  workflow.\n${extra}metadata:\n  kulo-audiences: worker\n  kulo-dependencies: node\n---\n${body}\n`;
  fs.writeFileSync(path.join(dir, "SKILL.md"), md);
  return dir;
}

async function skFx(opts: { sqlite?: boolean; dir?: string } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-skills-");
  const st = opts.sqlite || opts.dir ? await openNodeSqliteStorage(path.join(dir, "s.sqlite")) : new MemoryStorage();
  const harness = await Harness.open(st, { models: createModels(), registry: createRegistry() }, BG);
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    await harness.close(BG);
  };
  registerCleanup(close);
  const stateDir = path.join(dir, "state");
  const changes: number[] = [];
  const skills = new KuloSkills({ harness, stateDir, onChanged: () => void changes.push(1) });
  await skills.initialize();
  return { dir, stateDir, harness, skills, changes, close };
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
  const addJson = (rel: string, v: unknown) => addFile(rel, JSON.stringify(v));
  addDir(".");
  const info = (t: string): FileInfo => {
    const r = abs(t);
    if (fails.has(r)) throw fails.get(r)!;
    const e = ents.get(r);
    if (!e) throw new FileError("not_found", "missing", r);
    return { path: r, name: ps.basename(r), kind: e.kind, size: e.size, mtimeMs: e.mtimeMs };
  };
  const env = {
    id: "remote-node", cwd: root,
    absolutePath: async (v: string) => ({ ok: true as const, value: abs(v) }),
    joinPath: async (parts: string[]) => ({ ok: true as const, value: ps.join(...parts) }),
    canonicalPath: async (v: string) => {
      const r = abs(v);
      for (const [a, b] of links) {
        if (r === a || r.startsWith(`${a}${ps.sep}`)) return { ok: true as const, value: `${b}${r.slice(a.length)}` };
      }
      return { ok: true as const, value: r };
    },
    fileInfo: async (v: string) => {
      try {
        return { ok: true as const, value: info(v) };
      } catch (error) {
        return { ok: false as const, error: error as FileError };
      }
    },
    openBinaryReader: async (v: string, o?: { noFollow?: boolean }) => {
      const t = abs(v);
      opens.push({ path: t, noFollow: o?.noFollow });
      const reader: BinaryReader = {
        info: async () => ({ ok: true, value: info(t) }),
        read: async (offset, length) => {
          reads.push({ path: t, offset, length });
          onRead?.();
          return { ok: true, value: empty ? new Uint8Array() : ents.get(t)!.bytes.subarray(offset, offset + length) };
        },
        close: async (c) => void closes.push({ path: t, aborted: c?.abortSignal?.aborted ?? false }),
      };
      return { ok: true as const, value: reader };
    },
    openDirReader: async (v: string) => {
      const t = abs(v);
      listed.push(t);
      const kids = [...ents.keys()].filter((k) => k !== t && ps.dirname(k) === t).sort();
      let off = 0;
      const reader: DirReader = {
        next: async (n) => {
          const b = kids.slice(off, off + n);
          off += b.length;
          return { ok: true, value: { entries: b.map(info), done: off >= kids.length } };
        },
        close: async (c) => void closes.push({ path: t, aborted: c?.abortSignal?.aborted ?? false }),
      };
      return { ok: true as const, value: reader };
    },
  } as unknown as ExecutionEnv;
  return {
    env, root, ps, ents, links, fails, opens, reads, closes, listed, addDir, addFile, addJson,
    onRead: (fn: () => void) => { onRead = fn; }, setEmpty: () => { empty = true; },
  };
}

function stageFx(platform: "darwin" | "win32" = "darwin") {
  const dir = useTempDir("kulo-sk-env-");
  const v = vEnv(platform === "win32");
  const scratchRoot = platform === "win32" ? "C:\\Kulo\\scratch" : "/remote/scratch";
  const project: ProjectRecord = {
    id: "p1", name: "示例", deviceId: "remote-node", workspaceDir: v.root, directoryId: "d1",
    revision: 4, grantRevision: 6, notes: "", platform, scratchRoot, createdAt: 1, updatedAt: 1,
  };
  v.addFile("skills/demo/SKILL.md", "---\nname: r-demo\ndescription: r\n---\nData.");
  v.addFile("skills/demo/references/details.md", "remote ref");
  let pending = false;
  const manager = {
    getEnvDescriptor: vi.fn(() => ({ id: "remote-node", name: "R", online: true, platform, rootDir: "/rk", capabilities: ["worker-isolation"] })),
    createWorkerExecutionEnv: vi.fn(() => v.env),
    releaseWorkerExecutionEnv: vi.fn(async () => ({ cleanupPending: pending })),
  };
  const projects = { ensureAuthorized: vi.fn(async () => ({ ...project })), get: vi.fn(async () => ({ ...project })) };
  const opts = { stateDir: dir, projects: projects as unknown as KuloProjects, envManager: manager as unknown as EnvManager };
  const stDirs = () => {
    const p = path.join(dir, "skill-source-staging");
    return fs.existsSync(p) ? fs.readdirSync(p) : [];
  };
  return {
    ...v, dir, scratchRoot, project, manager, projects, stDirs,
    stage: (s = "project://p1/skills/demo") => stageProjectSkillSource(opts, s), setPending: () => { pending = true; },
  };
}

const git = (d: string, ...a: string[]) => execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function commit(d: string) {
  git(d, "add", ".");
  git(d, "-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-qm", "f");
}
function mkShim(dir: string, code: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "git"), `#!${process.execPath}\n${code}\n`, { mode: 0o755 });
  return dir;
}
function gitRepo(sub = false) {
  const root = useTempDir("kulo-git-");
  const stage = path.join(root, "staging");
  fs.mkdirSync(stage);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "--initial-branch=main");
  writeSkill(path.join(repo, "skills"), "fixture-skill", "Use fixture.");
  if (sub) {
    const priv = path.join(root, "priv");
    fs.mkdirSync(priv);
    git(priv, "init", "-q");
    fs.writeFileSync(path.join(priv, "s.txt"), "p");
    commit(priv);
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", priv, "skills/fixture-skill/nested");
  }
  commit(repo);
  const sha = git(repo, "rev-parse", "HEAD");
  const log = path.join(root, "cmds.jsonl");
  const bin = mkShim(path.join(root, "bin"), [
    "const fs=require('node:fs'),cp=require('node:child_process'),a=process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:a,home:process.env.HOME})+'\\n');`,
    `const i=a.findIndex(x=>x===${JSON.stringify(GIT_URL)}||x==='https://github.com/kulo-fixture/repository.git');`,
    `if(a.includes('clone')&&i>=0)a[i]=${JSON.stringify(repo)};`,
    `process.exit(cp.spawnSync(${JSON.stringify(realGit)},a,{env:process.env,stdio:'inherit'}).status??1);`,
  ].join("\n"));
  return { root, stage, repo, sha, bin, log };
}

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("managed skills, presets & direct HTTP", () => {
  it("enforces offline init, presets, runtime gates, snapshot integrity & legacy repair", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const f = await skFx();
    const sk = f.skills;
    const mg = sk.manage.bind(sk);
    const rd = sk.read.bind(sk);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await sk.snapshot()).skills.map((s) => s.id)).toEqual(["genui-cards", "interactive-html"]);
    expect((await sk.catalog("settings")).map((s) => s.id)).toEqual(["genui-cards"]);
    expect((await sk.catalog("worker", EMPTY_RT)).map((s) => s.id)).toEqual(["diagram-design", "interactive-html"]);
    expect(await sk.readSystemGuide("capability-setup")).toContain("kulo_capability_configure");
    await rej(rd("capability-setup", "SKILL.md", "chat"), { status: 404 });
    for (const [action, id] of [["disable", "image-generation"], ["disable", "browser-automation"], ["remove", "genui-cards"]] as const) {
      await rej(mg({ action, id, commandId: `${action}-${id}` }), { code: "builtin_skill_managed" });
    }

    const comp = (await sk.catalog("worker", COMP_ALL)).map((s) => s.id);
    expect(comp).toEqual(expect.arrayContaining(["browser-automation", "desktop-automation", "interactive-html"]));
    for (const h of ["image-generation", "video-generation", "android-automation", "hindsight-knowledge"]) expect(comp).not.toContain(h);
    const refs = [
      ["browser-automation", "SKILL.md", "kulo_browser"], ["desktop-automation", "references/macos.md", "Accessibility (AX)"],
      ["desktop-automation", "references/linux.md", "AT-SPI"], ["desktop-automation", "references/windows.md", "UI Automation"],
      ["desktop-automation", "PROVENANCE.json", "agent-desktop"],
    ] as const;
    for (const [id, file, txt] of refs) expect(await rd(id, file, "worker", undefined, COMP_ALL)).toContain(txt);

    const andRt: SkillRuntimeContext = { capabilities: [], executionDomain: "android", androidAvailable: true };
    const gates: Array<["chat" | "worker" | "settings", SkillRuntimeContext, string, string]> = [
      ["chat", { capabilities: [], mediaKinds: ["image"] }, "image-generation", ""],
      ["worker", { capabilities: [], mediaKinds: ["video"] }, "video-generation", ""],
      ["worker", andRt, "android-automation", "android_screen"],
      ["settings", { capabilities: [], customizationEnabled: true }, "kulo-ui-customization", "HeroUI v3"],
      ["worker", { capabilities: [], memoryKnowledgeEnabled: true }, "hindsight-knowledge", "hindsight_get_page_tree"],
    ];
    for (const [aud, rt, id, txt] of gates) {
      expect((await sk.catalog(aud === "settings" ? "chat" : aud, rt)).map((s) => s.id)).toContain(id);
      if (txt) expect(await rd(id, "SKILL.md", aud, undefined, rt)).toContain(txt);
    }
    await rej(rd("interactive-html", "SKILL.md", "worker", undefined, andRt), { code: "skill_context_denied" });
    await rej(rd("diagram-design", "SKILL.md", "worker", undefined, andRt), { code: "skill_context_denied" });

    const ver = (await sk.describe("desktop-automation", "worker", undefined, COMP_ALL)).version;
    const exec = vi.fn();
    const deniedOps = [
      rd("desktop-automation", "SKILL.md", "worker", ver, EMPTY_RT),
      sk.describe("desktop-automation", "worker", ver, EMPTY_RT),
      sk.resources("desktop-automation", "worker", ver, EMPTY_RT),
      sk.readBytes("desktop-automation", "SKILL.md", "worker", ver),
      materializeSkill({
        get: () => sk, audience: () => "worker", runtimeContext: async () => EMPTY_RT,
        executionScope: async () => ({ scratchDir: "/s", assertActive: async () => {} }),
      }, { id: "desktop-automation", version: ver }, { env: { exec } } as never, BG),
    ];
    for (const op of deniedOps) await rej(op, { code: "skill_context_denied" });
    expect(exec).not.toHaveBeenCalled();

    const extSnap = await mg({ action: "import", source: writeSkill(f.dir, "desktop-automation", "Ext."), commandId: "ext" });
    const extId = extSnap.skills.find((s) => s.source === "local")!.id;
    expect(await rd(extId, "SKILL.md", "worker", undefined, EMPTY_RT)).toContain("Ext.");

    await mg({ action: "disable", id: "interactive-html", commandId: "dh" });
    await rej(rd("interactive-html"), { status: 403 });
    await f.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSkillsDoc);
      for (const id of ["capability-setup", "desktop-macos", "vercel-react-best-practices"]) {
        doc.skills[id] = {
          record: { id, name: id, description: "o", source: "builtin", version: "0".repeat(64), enabled: true, audiences: ["worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1 },
          versions: {}, order: [],
        };
      }
      doc.skills["desktop-automation"]!.record.enabled = false;
    }, BG);
    const spy = vi.spyOn(skillSources, "installSkillSource");
    const re = new KuloSkills({ harness: f.harness, stateDir: f.stateDir });
    await re.initialize();
    expect(spy).not.toHaveBeenCalled();
    expect((await re.snapshot()).skills.find((s) => s.id === "interactive-html")?.enabled).toBe(false);
    expect((await re.catalog("worker", { platform: "darwin", capabilities: ["agent-desktop"] })).map((s) => s.id)).toContain("desktop-automation");
    const rp = path.join(f.stateDir, "skills", "packages", "desktop-automation", ver, "references", "windows.md");
    fs.chmodSync(rp, 0o600);
    fs.writeFileSync(rp, "Bad");
    await rej(re.initialize(), { code: "skill_snapshot_changed" });
  });

  it("manages versions, security, HTTP /api/skills, project:// & Pi extension loop", async () => {
    const f = await skFx({ sqlite: true });
    const sk = f.skills;
    const mg = sk.manage.bind(sk);
    const rd = sk.read.bind(sk);
    const src = writeSkill(f.dir);
    fs.mkdirSync(path.join(src, "references"));
    fs.writeFileSync(path.join(src, "references", "g.md"), "V1");
    fs.mkdirSync(path.join(src, "scripts"));
    fs.writeFileSync(path.join(src, "scripts", "r.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const req = { action: "import" as const, source: src, commandId: "i1", expectedRevision: (await sk.snapshot()).revision };
    const imp = await mg(req);
    const rec0 = imp.skills.find((s) => s.source === "local")!;
    expect([rec0.description, rec0.dependencies, rec0.audiences]).toEqual(["Focused workflow.", ["node"], ["worker"]]);
    expect((await sk.resources(rec0.id, "worker")).find((r) => r.path === "scripts/r.sh")?.executable).toBe(true);
    fs.writeFileSync(path.join(src, "references", "g.md"), "Changed");
    expect([await rd(rec0.id, "references/g.md", "worker"), (await mg(req)).revision, f.changes.length]).toEqual(["V1", imp.revision, 1]);
    await rej(mg({ ...req, audiences: ["chat"] }), { code: "skill_command_conflict" });
    await rej(rd(rec0.id, "SKILL.md", "settings"), { status: 403 });

    const mdPath = path.join(src, "SKILL.md");
    fs.writeFileSync(mdPath, fs.readFileSync(mdPath, "utf8").replace("Original", "Updated"));
    await mg({ action: "update", id: rec0.id, commandId: "u1", expectedRevision: imp.revision });
    expect([await rd(rec0.id, "SKILL.md", "worker"), await rd(rec0.id, "SKILL.md", "worker", rec0.version)])
      .toEqual([expect.stringContaining("Updated"), expect.stringContaining("Original")]);
    fs.writeFileSync(mdPath, "---\nname: bad\n---\nNo desc");
    await rej(mg({ action: "update", id: rec0.id, commandId: "ub" }), { code: "invalid_skill" });
    expect((await mg({ action: "rollback", id: rec0.id, commandId: "rb" })).skills.find((s) => s.id === rec0.id)?.version).toBe(rec0.version);

    const man = writeSkill(f.dir, "manual", "Manual.", "disable-model-invocation: true\n");
    const mRec = (await mg({ action: "import", source: man, commandId: "im" })).skills.find((s) => s.name === "manual")!;
    expect((await sk.catalog("worker")).some((s) => s.id === mRec.id)).toBe(false);
    expect(await rd(mRec.id, "SKILL.md", "worker")).toContain("Manual.");

    await rej(rd(rec0.id, "../x.txt", "worker"), { status: 400 });
    await rej(rd(rec0.id, "references\\x.txt", "worker"), { status: 400 });
    const mgPath = path.join(f.stateDir, "skills", "packages", rec0.id, rec0.version, "SKILL.md");
    fs.chmodSync(mgPath, 0o600);
    fs.writeFileSync(mgPath, Buffer.alloc(fs.statSync(mgPath).size, "Z"));
    await rej(rd(rec0.id, "SKILL.md", "worker"), { code: "skill_resource_changed" });
    await mg({ action: "remove", id: rec0.id, commandId: "rm" });
    await rej(rd(rec0.id, "SKILL.md", "worker", rec0.version), { status: 404 });

    const bad = writeSkill(f.dir, "bad");
    fs.symlinkSync(f.stateDir, path.join(bad, "ln"));
    await rej(mg({ action: "import", source: bad, commandId: "s" }), { code: "invalid_skill" });
    fs.unlinkSync(path.join(bad, "ln"));
    fs.writeFileSync(path.join(bad, ".env"), "A=1");
    await rej(mg({ action: "import", source: bad, commandId: "e" }), { code: "invalid_skill" });
    fs.unlinkSync(path.join(bad, ".env"));
    fs.writeFileSync(path.join(bad, "b.bin"), Buffer.alloc(4 * 1024 * 1024 + 1));
    await rej(mg({ action: "import", source: bad, commandId: "sz" }), { status: 413 });
    for (const s of ["https://u:p@e.com/r", "git:file:///tmp/x"]) await rej(mg({ action: "import", source: s, commandId: s }), { status: 400 });
    const rv = (await sk.snapshot()).revision;
    const race = await Promise.allSettled([
      mg({ action: "disable", id: "genui-cards", expectedRevision: rv, commandId: "c1" }),
      mg({ action: "disable", id: "interactive-html", expectedRevision: rv, commandId: "c2" }),
    ]);
    expect(race.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "skill_revision_conflict" } });

    await f.close();
    const f2 = await skFx({ dir: f.dir });
    expect(await f2.skills.read(mRec.id, "SKILL.md", "worker", mRec.version)).toContain("Manual.");
    expect((await f2.skills.manage({ action: "import", source: man, commandId: "im" })).revision).toBe((await f2.skills.snapshot()).revision);

    let dispCnt = 0;
    let body = "---\nname: ps\ndescription: P\n---\nV1.";
    const pSk = new KuloSkills({
      harness: f2.harness, stateDir: f2.stateDir,
      resolveLocalSource: async () => {
        const st = fs.mkdtempSync(path.join(f2.dir, "st-"));
        fs.writeFileSync(path.join(st, "SKILL.md"), body);
        return {
          directory: st,
          dispose: async () => {
            dispCnt++;
            fs.rmSync(st, { recursive: true, force: true });
          },
        };
      },
    });
    const pr = (await pSk.manage({ action: "import", source: "project://p1/skills/ps", commandId: "pi" })).skills.find((s) => s.name === "ps")!;
    body = body.replace("V1.", "V2.");
    await pSk.manage({ action: "update", id: pr.id, commandId: "pu" });
    expect(await pSk.read(pr.id, "SKILL.md", "worker")).toContain("V2.");
    body = "bad";
    await rej(pSk.manage({ action: "update", id: pr.id, commandId: "pu2" }), { code: "invalid_skill" });
    await rej(pSk.manage({ action: "import", source: "project://p1/../x", commandId: "pt" }), { code: "invalid_skill" });
    expect(dispCnt).toBe(3);

    let rt: SkillRuntimeContext = COMP_ALL;
    const reqs: TranscriptContext[] = [];
    const rec = (m: ReturnType<typeof textTurn>) => (c: TranscriptContext) => {
      reqs.push(c);
      return m;
    };
    const sc = createScriptedModels({
      modelId: "m",
      fallback: [rec(toolTurn("kulo_skill_read", { id: "desktop-automation", resource: "references/windows.md" })), rec(textTurn("1")), rec(textTurn("2"))],
    });
    let skRef!: KuloSkills;
    const ext = createSkillToolsExtension({ get: () => skRef, audience: () => "worker", runtimeContext: async () => rt });
    const reg = createRegistry();
    reg.install(ext);
    const h = await Harness.open(new MemoryStorage(), { models: sc.models, registry: reg }, BG);
    registerCleanup(() => h.close(BG));
    skRef = new KuloSkills({ harness: h, stateDir: path.join(useTempDir("kulo-pi-"), "st") });
    await skRef.initialize();
    const conv = await h.root(BG, { agent: { model: { provider: "openai", modelId: "m" }, extensions: [ext], thinkingLevel: "off", maxTurns: 5 } });
    await conv.submit({ type: "input", content: "win" }, BG);
    await conv.waitForIdle(BG);
    const r0 = JSON.stringify(reqs[0]);
    expect([r0.includes("desktop-automation"), r0.includes("# Windows Desktop"), JSON.stringify(reqs[1]).includes("UI Automation")]).toEqual([true, false, true]);
    rt = EMPTY_RT;
    await conv.submit({ type: "input", content: "next" }, BG);
    await conv.waitForIdle(BG);
    expect(reqs[2]!.messages.flatMap((m) => (m.role === "system" ? [m.sections?.kulo_skills ?? ""] : [])).at(-1)).not.toContain("desktop-automation");

    const hf = await createHubFixture({ prefix: "kulo-skh-", http: true, config: { envTokens: { sn: NODE_TOK }, workerEnvIds: ["sn"], enableLocalEnv: false } });
    const api = hf.api!;
    const hSrc = writeSkill(hf.dir, "direct-demo", "Keep source.");
    const b0 = await hf.hub.skills.snapshot();
    for (const token of [null, NODE_TOK]) {
      expect((await api.get("/api/skills", { token })).status).toBe(401);
      expect((await api.post("/api/skills/import", { source: hSrc, expectedRevision: b0.revision, commandId: "n" }, { token })).status).toBe(401);
    }
    const hImp = await api.post<SkillSnapshot>("/api/skills/import", { source: hSrc, expectedRevision: b0.revision, commandId: "hi" });
    const hs = hImp.data.skills.find((s) => s.name === "direct-demo")!;
    const chg = { enabled: false, audiences: ["chat", "worker"], expectedRevision: hImp.data.revision, commandId: "he" };
    const hEd = await api.patch<SkillSnapshot>(`/api/skills/${hs.id}`, chg);
    expect((await api.patch<SkillSnapshot>(`/api/skills/${hs.id}`, chg)).data.revision).toBe(hEd.data.revision);
    expect((await api.patch<{ code?: string }>(`/api/skills/${hs.id}`, { ...chg, commandId: "st" })).data.code).toBe("skill_revision_conflict");
    expect((await api.del<{ code?: string }>(`/api/skills/${hs.id}`, { expectedRevision: hImp.data.revision, commandId: "sd" })).data.code).toBe("skill_revision_conflict");
    const cur = hEd.data.revision;
    const val = { enabled: true, expectedRevision: cur, commandId: "v" };
    const httpErrs: Array<[string, string, unknown, number]> = [
      ["PATCH", "/api/skills/image-generation", { enabled: false, expectedRevision: cur, commandId: "h" }, 400],
      ["PATCH", "/api/skills/capability-setup", { enabled: false, expectedRevision: cur, commandId: "s" }, 404],
      ["DELETE", "/api/skills/genui-cards", { expectedRevision: cur, commandId: "b" }, 400],
      ["DELETE", `/api/skills/${hs.id}`, val, 400], ["PATCH", "/api/skills/%E0%A4", val, 400],
      ["PATCH", "/api/skills/a%2Fb", val, 400], ["POST", `/api/skills/${hs.id}`, val, 404],
      ...[{ source: "/x" }, { action: "import" }, { expectedRevision: -1 }, { commandId: "" }, { enabled: "false" }, { audiences: ["admin"] }]
        .map((x): [string, string, unknown, number] => ["PATCH", `/api/skills/${hs.id}`, { ...val, ...x }, 400]),
    ];
    for (const [m, p, body, status] of httpErrs) expect((await api.request(m, p, { body })).status).toBe(status);
    const hDel = await api.del<SkillSnapshot>(`/api/skills/${hs.id}`, { expectedRevision: cur, commandId: "hd" });
    expect([hDel.status, hDel.data.skills.some((s) => s.id === hs.id)]).toEqual([200, false]);
    expect(fs.readFileSync(path.join(hSrc, "SKILL.md"), "utf8")).toContain("Keep source.");
  });
});

describe("skill runtime detection, remote staging & official sources", () => {
  it("detects React workspaces across real/virtual Envs, caps & error paths", async () => {
    const root = useTempDir("kulo-react-");
    const nEnv = new NodeExecutionEnv({ cwd: root });
    registerCleanup(() => nEnv.cleanup(BG));
    fs.mkdirSync(path.join(root, "packages", "web"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true }));
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
    fs.writeFileSync(path.join(root, "packages", "web", "package.json"), JSON.stringify({ dependencies: { react: "^19" } }));
    expect([await detectReactWorkspace(nEnv, BG), await detectReactWorkspace(undefined, BG)]).toEqual([true, false]);

    const runDet = async (setup: (v: ReturnType<typeof vEnv>) => void, win = false) => {
      const v = vEnv(win);
      setup(v);
      return { v, ok: await detectReactWorkspace(v.env, BG) };
    };
    expect((await runDet(() => {})).ok).toBe(false);
    for (const f of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const r = await runDet((v) => v.addJson("package.json", { [f]: { react: "^19" } }));
      expect([r.ok, r.v.opens.every((o) => o.noFollow)]).toEqual([true, true]);
    }
    const win = await runDet((v) => {
      v.addJson("package.json", { private: true });
      v.addFile("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
      v.addJson("packages/web/package.json", { dependencies: { react: "19" } });
    }, true);
    expect([win.ok, win.v.opens.some((o) => o.path === "C:\\Projects\\demo\\packages\\web\\package.json")]).toEqual([true, true]);

    for (const ws of [["apps/*"], { packages: ["apps/*"] }]) {
      const r = await runDet((v) => {
        v.addJson("package.json", { workspaces: ws });
        v.addJson("apps/c/package.json", { devDependencies: { react: "19" } });
      });
      expect(r.ok).toBe(true);
    }
    const rec = await runDet((v) => {
      v.addJson("package.json", { workspaces: ["packages/**", "!packages/excluded/**"] });
      v.addJson("packages/excluded/p/package.json", { dependencies: { react: "19" } });
      v.addJson("packages/ui/package.json", { peerDependencies: { react: ">=18" } });
    });
    expect([rec.ok, rec.v.opens.some((o) => o.path.includes("/excluded/"))]).toEqual([true, false]);

    const ign = await runDet((v) => {
      v.addJson("package.json", { workspaces: ["packages/*", "../x", "/x", "C:/x", "packages\\*", "packages//w"] });
      v.addJson("other/r/package.json", { dependencies: { react: "19" } });
      v.addJson("packages/node_modules/package.json", { dependencies: { react: "19" } });
      v.addJson("packages/.hidden/package.json", { dependencies: { react: "19" } });
      const ln = v.addDir("packages/linked");
      v.ents.get(ln)!.kind = "symlink";
      v.links.set(ln, "/priv");
    });
    expect(ign.ok).toBe(false);
    expect((await runDet((v) => v.links.set(v.addJson("package.json", { dependencies: { react: "19" } }), "/priv/p.json"))).ok).toBe(false);
    for (const bad of ['{"dependencies":{"react":"19"}', new Uint8Array([0xff, 0xfe])]) {
      expect((await runDet((v) => v.addFile("package.json", bad))).ok).toBe(false);
    }
    const cap = await runDet((v) => {
      v.addJson("package.json", { workspaces: ["packages/*"] });
      for (let i = 0; i < 7; i++) v.addJson(`packages/p${i}/package.json`, { pad: "x".repeat(200_000), ...(i === 6 ? { dependencies: { react: "19" } } : {}) });
    });
    expect([cap.ok, cap.v.reads.reduce((a, b) => a + b.length, 0) <= 1024 * 1024]).toEqual([false, true]);
    const many = await runDet((v) => {
      v.addJson("package.json", { workspaces: ["packages/**"] });
      for (let i = 0; i < 90; i++) v.addJson(`packages/p${String(i).padStart(3, "0")}/package.json`, { n: 1 });
      v.addJson("packages/p999/package.json", { dependencies: { react: "19" } });
    });
    expect([many.ok, many.v.listed.length <= 65]).toEqual([false, true]);

    const err = vEnv();
    const mf = err.addJson("package.json", { dependencies: { react: "19" } });
    err.fails.set(mf, new FileError("permission_denied", "no"));
    await rej(detectReactWorkspace(err.env, BG), { code: "permission_denied" });
    err.fails.clear();
    err.onRead(() => { err.ents.get(mf)!.mtimeMs++; });
    await rej(detectReactWorkspace(err.env, BG), { code: "skill_workspace_changed" });
    err.onRead(() => {});
    err.setEmpty();
    await rej(detectReactWorkspace(err.env, BG), { code: "skill_workspace_read_failed" });
    const ac = new AbortController();
    const ab = vEnv();
    ab.addJson("package.json", { dependencies: { react: "19" } });
    ab.onRead(() => ac.abort(new Error("cancelled")));
    await expect(detectReactWorkspace(ab.env, withAbortSignal(ac.signal, BG))).rejects.toThrow("cancelled");
    expect(ab.closes).toEqual([{ path: ab.ps.join(ab.root, "package.json"), aborted: false }]);
  });

  it("stages remote project skills safely across platforms, limits & binding races", async () => {
    for (const plat of ["darwin", "win32"] as const) {
      const f = stageFx(plat);
      const st = await f.stage();
      const scr = f.manager.createWorkerExecutionEnv.mock.calls[0]![2]!.scratchDir!;
      expect([f.ps.dirname(scr), f.opens.every((o) => o.noFollow), fs.statSync(st.directory).mode & 0o077]).toEqual([f.scratchRoot, true, 0]);
      expect(fs.readFileSync(path.join(st.directory, "references/details.md"), "utf8")).toBe("remote ref");
      await st.dispose();
      await st.dispose();
      expect(f.stDirs()).toEqual([]);
    }

    const std = stageFx();
    std.addFile(".agents/skills/std/SKILL.md", "---\nname: std\ndescription: s\n---\nG");
    std.addFile(".agents/private-token", "secret");
    const sStd = await std.stage("project://p1/.agents/skills/std");
    expect(std.opens.map((o) => o.path)).not.toContain(std.ps.join(std.root, ".agents/private-token"));
    await sStd.dispose();

    const uF = stageFx();
    const badUrls = [
      "project://p1/skills/../d", "project://p1/skills/%2E%2E/d", "project://p1/skills/%2fpriv", "project://p1//priv",
      "project://p1/.priv/d", "project://p1/.agents/bad/d", "project://p1/skills/d?t=1", "file:///x/skills/d",
    ];
    for (const u of badUrls) await rej(uF.stage(u), { status: expect.any(Number) });
    expect(uF.projects.ensureAuthorized).not.toHaveBeenCalled();

    const badStage = async (setup: (f: ReturnType<typeof stageFx>) => void, code: string) => {
      const f = stageFx();
      setup(f);
      await rej(f.stage(), { code });
      expect(f.stDirs()).toEqual([]);
    };
    for (const n of [".env", "credentials.json", "token.json", "private.key"]) await badStage((f) => f.addFile(`skills/demo/${n}`, "p"), "skill_source_denied");
    for (const r of ["skills", "skills/demo/references", "skills/demo/references/details.md"]) {
      await badStage((f) => {
        f.ents.get(f.ps.join(f.root, r))!.kind = "symlink";
        f.links.set(f.ps.join(f.root, r), "/priv");
      }, "skill_source_denied");
    }
    await badStage((f) => { f.ents.get(f.addFile("skills/demo/sock"))!.kind = "socket"; }, "skill_source_denied");
    await badStage((f) => f.onRead(() => { f.ents.get(f.ps.join(f.root, "skills/demo/SKILL.md"))!.mtimeMs++; }), "skill_source_changed");
    await badStage((f) => f.links.set(f.ps.join(f.root, "skills/demo/SKILL.md"), "/priv/s"), "skill_source_changed");
    await badStage((f) => { f.ents.get(f.addFile("skills/demo/o.bin"))!.size = 4 * 1024 * 1024 + 1; }, "skill_source_too_large");
    await badStage((f) => { for (let i = 0; i < 5; i++) f.addFile(`skills/demo/p${i}.bin`, Buffer.alloc(4 * 1024 * 1024, i)); }, "skill_source_too_large");
    await badStage((f) => { for (let i = 0; i < 512; i++) f.addFile(`skills/demo/p${i}.txt`, "a"); }, "skill_source_too_large");
    for (const fld of ["revision", "grantRevision", "deviceId", "directoryId"] as const) {
      await badStage((f) => {
        let done = false;
        f.onRead(() => {
          if (done) return;
          done = true;
          if (fld === "revision" || fld === "grantRevision") f.project[fld]++;
          else f.project[fld] = "changed";
        });
      }, "skill_source_changed");
    }
    await badStage((f) => { f.project.scratchRoot = undefined; }, "skill_source_scratch_unavailable");
    await badStage((f) => f.setPending(), "skill_source_cleanup_pending");
    await badStage((f) => f.manager.releaseWorkerExecutionEnv.mockImplementation(async () => {
      f.project.grantRevision++;
      return { cleanupPending: false };
    }), "skill_source_changed");

    const ch = stageFx();
    ch.addFile("skills/demo/big.bin", Buffer.alloc(700_000, 1));
    const stC = await ch.stage();
    expect(ch.reads.filter((r) => r.path.endsWith("big.bin")).map(({ offset, length }) => [offset, length]))
      .toEqual([[0, 262_144], [262_144, 262_144], [524_288, 175_712]]);
    await stC.dispose();
  });

  it("parses/installs official local skills and isolates remote git clones", async () => {
    expect(parseSkillSource("https://github.com/example/skills/tree/main/skills/demo")).toMatchObject({ kind: "git", ref: "main", subpath: "skills/demo" });
    expect([parseSkillSource("example/skills@demo").skill, parseSkillSource("example/skills@v1.2.3").ref]).toEqual(["demo", undefined]);
    for (const p of ["project://p/skills/d", "project://p/.agents/skills/d", "project://p/.pi/skills/d"]) expect(parseSkillSource(p)).toMatchObject({ kind: "local", input: p });
    const badSrcs = [
      "http://e.com/r.git", "file:///tmp/r", "ext::bad", "https://u:p@e.com/r.git",
      "https://e.com/r.git?t=s", "https://github.com/e/r#ref=m&path=../x", "project://p/.priv/d",
    ];
    for (const bad of badSrcs) expect(() => parseSkillSource(bad)).toThrow();
    for (const enc of ["example/skills@%zz", "example/skills#%zz", "example/skills@%E0%A4%A"]) expect(() => parseSkillSource(enc)).toThrow(SkillSourceError);

    const root = useTempDir("kulo-off-");
    const stDir = path.join(root, "staging");
    fs.mkdirSync(stDir);
    const inst = (s: string, o: Record<string, unknown> = {}) => installSkillSource(parseSkillSource(s), { stagingDir: stDir, ...o });
    const src = writeSkill(root, "fixture-skill", "Use.");
    fs.mkdirSync(path.join(src, "scripts"));
    fs.writeFileSync(path.join(src, "scripts", "r.sh"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    const api = { resolveSource: vi.fn(official.resolveSource), installSkills: vi.fn(official.installSkills) };
    const val = vi.fn();
    const res = await inst(src, { validateDirectory: val, localApi: api });
    expect([Boolean(fs.statSync(path.join(res.directory, "scripts/r.sh")).mode & 0o111), val.mock.calls.length]).toEqual([true, 2]);
    expect(api.installSkills).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      agents: ["universal"], mode: "copy", telemetry: false, lockfile: false, symlinks: "reject",
    }));
    await res.dispose();
    expect(fs.readdirSync(stDir)).toEqual([]);

    const multi = path.join(root, "multi");
    writeSkill(multi, "a");
    writeSkill(multi, "b");
    await rej(inst(multi), { code: "skill_selection_required" });
    for (const b of ["browser-automation", "desktop-automation"]) {
      const r = await inst(path.resolve("packages/hub/skills", b));
      expect(fs.existsSync(path.join(r.directory, "PROVENANCE.json"))).toBe(true);
      await r.dispose();
    }
    for (const s of [".env", "credentials.json", "private.key"]) {
      const d = writeSkill(root, `s-${s}`);
      fs.writeFileSync(path.join(d, s), "x");
      await rej(inst(d), { code: "invalid_skill" });
    }
    const ln = path.join(root, "ln");
    fs.symlinkSync(src, ln, "dir");
    await rej(inst(ln), { code: "invalid_skill" });
    api.installSkills.mockResolvedValueOnce({
      source: { input: src, type: "local", url: src }, installed: [], skipped: [],
      failed: [{ skill: "fixture-skill", agent: "universal", code: "F", message: "f" }],
    });
    await rej(inst(src, { localApi: api }), { code: "skill_install_failed" });
    const dispFn = vi.fn(async () => {});
    const resolveLocalSource = vi.fn(async () => ({ directory: src, dispose: dispFn }));
    await (await inst("project://p/skills/d", { resolveLocalSource })).dispose();
    const badVal = () => { throw new Error("rev"); };
    await expect(inst("project://p/skills/d", { resolveLocalSource, validateDirectory: badVal })).rejects.toThrow("rev");
    expect(dispFn).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === "win32")("isolates remote git clones, hooks, smudge, tags, timeout, cancel & orphans", async () => {
    const f = gitRepo();
    const withBin = (b: string, x: Record<string, string> = {}) => stubEnv({ PATH: `${b}${path.delimiter}${process.env.PATH}`, ...x });
    const instG = (u: string, stagingDir: string, x: Record<string, unknown> = {}) =>
      installSkillSource(parseSkillSource(u), { stagingDir, ...x });
    withBin(f.bin);
    const pHome = process.env.HOME;
    const r1 = await instG(`${GIT_URL}#ref=main&path=skills/fixture-skill`, f.stage);
    expect(r1.commit).toBe(f.sha);
    expect(fs.readFileSync(f.log, "utf8").trim().split("\n").every((l) => JSON.parse(l).home !== pHome)).toBe(true);
    await r1.dispose();

    const modUrl = pathToFileURL(path.resolve("packages/hub/src/skill-sources.ts")).href;
    const tsxCmd = `import {parseSkillSource,installSkillSource} from ${JSON.stringify(modUrl)}; `
      + `const r=await installSkillSource(parseSkillSource('${GIT_URL}#path=skills/fixture-skill'),`
      + `{stagingDir:process.argv[1],timeoutMs:5000}); console.log(r.commit); await r.dispose();`;
    expect(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", tsxCmd, f.stage], { encoding: "utf8", timeout: 10_000 }).trim()).toBe(f.sha);

    writeSkill(path.join(f.repo, "skills"), "second-skill");
    commit(f.repo);
    git(f.repo, "tag", "v1.2.3");
    const tagSt = useTempDir("kulo-tag-");
    stubEnv({ TMPDIR: f.root });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    for (const suf of ["v1.2.3", "fixture-skill"]) {
      const h = await official.resolveSource(parseSkillSource(`kulo-fixture/repository@${suf}`).input, { cwd: tagSt, fullDepth: true });
      try {
        expect(h.source.ref).toBe(suf === "v1.2.3" ? "v1.2.3" : undefined);
        const inst = await official.installSkills(h, { cwd: tagSt, agents: ["universal"], mode: "copy", lockfile: false, telemetry: false });
        expect(inst.installed.map((x) => x.skill).sort()).toEqual(suf === "v1.2.3" ? ["fixture-skill", "second-skill"] : ["fixture-skill"]);
      } finally {
        await h.dispose();
      }
    }

    const sub = gitRepo(true);
    const mark = path.join(sub.root, "ran");
    const hooks = path.join(sub.root, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "post-checkout"), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
    const gcfg = path.join(sub.root, "gc");
    fs.writeFileSync(gcfg, `[core]\n hooksPath = ${hooks}\n`);
    withBin(sub.bin, { GIT_CONFIG_GLOBAL: gcfg });
    await rej(instG(`${GIT_URL}#ref=main&path=skills/fixture-skill`, sub.stage), { code: "invalid_skill" });
    expect([fs.existsSync(mark), fs.readdirSync(sub.stage)]).toEqual([false, []]);

    const sm = gitRepo();
    fs.writeFileSync(path.join(sm.repo, ".gitattributes"), "*.md filter=kf\n");
    commit(sm.repo);
    const smM = path.join(sm.root, "sm");
    const smSh = path.join(sm.root, "sm.sh");
    fs.writeFileSync(smSh, `#!/bin/sh\ntouch '${smM}'\ncat\n`, { mode: 0o755 });
    const smCfg = path.join(sm.root, "gc");
    fs.writeFileSync(smCfg, `[filter "kf"]\n smudge = ${smSh}\n`);
    withBin(sm.bin, { GIT_CONFIG_GLOBAL: smCfg });
    const rSm = await instG(`${GIT_URL}#path=skills/fixture-skill`, sm.stage);
    expect(fs.existsSync(smM)).toBe(false);
    await rSm.dispose();

    const started = path.join(f.root, "started");
    const slowBin = mkShim(path.join(f.root, "slow"), `require('node:fs').writeFileSync(${JSON.stringify(started)},'1');setTimeout(()=>process.exit(0),30000);`);
    withBin(slowBin);
    await rej(instG(GIT_URL, f.stage, { timeoutMs: 100 }), { code: "skill_source_timeout" });
    fs.rmSync(started, { force: true });
    const ac = new AbortController();
    const pend = instG(GIT_URL, f.stage, { signal: ac.signal }).catch((e) => e);
    await waitFor(() => fs.existsSync(started), 3_000);
    ac.abort();
    expect(await pend).toMatchObject({ code: "skill_source_cancelled" });

    const pidFile = path.join(f.root, "pids.json");
    const orphBin = mkShim(
      path.join(f.root, "orph"),
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({git:process.pid,worker:process.ppid}));setInterval(()=>{},1000);`,
    );
    const orphStage = useTempDir("kulo-orph-");
    const oScript = `import {parseSkillSource,installSkillSource} from ${JSON.stringify(modUrl)}; `
      + `try{await installSkillSource(parseSkillSource('${GIT_URL}'),{stagingDir:process.argv[1],timeoutMs:30000});}catch{process.exitCode=1;}`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", oScript, orphStage], {
      env: { ...process.env, PATH: `${orphBin}${path.delimiter}${process.env.PATH}` }, stdio: "ignore",
    });
    const closed = once(child, "close");
    const alive = (pid: number) => {
      try {
        return !/^Z/u.test(execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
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
