import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import {
  DEVICE_UNACKED_MAX_BYTES as DEV_MAX, EXTERNAL_AGENT_MCP_TOOL_NAMES as MCP_TOOLS,
  STREAM_UNACKED_MAX_BYTES as STR_MAX, decodeSequencedStreamChunk as decChunk, encodeSequencedStreamChunk as encChunk,
  type ChatAttachment, type ChatDisplayItem, type ExternalAgentRequest, type ExternalAgentRun, type MessagePart,
  type TicketCardView, type TicketRecord, type TopicSummary, type WorkerInspectResult,
} from "@kulo/protocol";
import {
  BRIDGE_EXTERNAL_AGENT_TOOL_ALLOWLIST as BRIDGE_TOOLS, EXTERNAL_AGENT_MCP_DEFINED_TOOL_NAMES as DEF_TOOLS,
  EnvManager, ExternalAgentService, KuloEnvAgent, ProjectDirectoryRegistry as DirReg,
  SAFE_HOST_GIT_ARGS as GIT_ARGS, StagedWorkspaceConflictError as ConflictErr,
  StagedWorkspaceOversizedError as OversizeErr, StagedWorkspaceService as StagedSvc, StreamResumeBuffer,
  applyStagedChanges as rawApply, buildLinuxSandboxArguments as linuxArgs, buildWindowsSandboxPolicy as winPol,
  buildWorkerSandboxProfile as macProf, cloneStagedWorkspace as cloneWs, computeStagedDiff as rawDiff,
  discoverGitWriteDeniedPaths as gitDenied, isExternalAgentRequest, isExternalAgentResponse, safeHostGitEnv as gitEnv,
} from "@kulo/env";
import {
  EXTERNAL_AGENT_TOOL_HANDLER_NAMES as HANDLER_TOOLS, INSPECT_RESULT_MAX_UTF8_BYTES as MAX_INSP,
  KuloStateDoc, KuloUploadStore, boundInspectResult as boundInsp, clampTicketCardReport as clampRep,
  hasPendingWorkspaceApply as hasPend, inferBuiltInWorkerPhaseAndFiles as inferPhase,
  spillOversizedReport as spillRep, type KuloHub,
} from "@kulo/hub";
import { formatStagedDiffRelayLines as fmtDiff, formatWorkerRelayMessage as fmtRelay } from "../packages/hub/src/prompts/events-and-jobs.js";
import {
  MAX_TASK_DELIVERABLE_BYTES as MAX_DELIV, TaskDeliverableError as DelivErr,
  listTaskDeliverables as listDeliv, readTaskDeliverable as readDeliv, reportFileReferences as repRefs,
  type TaskDeliverableOptions,
} from "../packages/hub/src/task-deliverables.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { callMcpJsonRpc, createFakeAcpPipe } from "./helpers/acp-harness.js";
import { collectContextTools, contentText, createHubFixture, isOrchestratorContext, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const j = path.join;
const hasSandbox = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const rd = (b: string, r: string) => fs.readFileSync(j(b, r), "utf8");
const has = (b: string, r: string) => fs.existsSync(j(b, r));
const snapState = async (hub: KuloHub) => (await hub.harness.snapshot(KuloStateDoc, ctx))!;
const txt = (s: string) => fauxAssistantMessage([fauxText(s)]);
const wWrite = (p: string, content: string) => toolTurn("write", { path: p, content });
const wRep = (summary: string, extra: Record<string, unknown> = {}) => toolTurn("kulo_report", { state: "ready", summary, ...extra });
const wPub = (args: Record<string, unknown>) => toolTurn("kulo_publish_asset", args);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);

function wrFiles(base: string, files: Record<string, string>) {
  for (const [rel, body] of Object.entries(files)) {
    const full = j(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}
const sDiff = (sourceDir: string, stagedDir: string, baseline: ReturnType<typeof cloneWs>, ex?: Partial<Parameters<typeof rawDiff>[0]>) =>
  rawDiff({ sourceDir, stagedDir, baseline, ...ex });
const sApply = (sourceDir: string, stagedDir: string, baseline: ReturnType<typeof cloneWs>, ex?: Partial<Parameters<typeof rawApply>[0]>) =>
  rawApply({ sourceDir, stagedDir, baseline, ...ex });
const waitReady = (hub: KuloHub, id: string, epoch?: number) =>
  waitFor(async () => {
    const t = (await snapState(hub))?.tickets[id];
    return t?.status === "ready" && (epoch === undefined || t.runEpoch === epoch) ? t : undefined;
  }, 10_000);

const sysText = (req: TranscriptContext) =>
  [typeof req.systemPrompt === "string" ? req.systemPrompt : "", ...req.messages.filter((m) => m.role === "system").flatMap((m) => [
    "content" in m ? (typeof m.content === "string" ? m.content : JSON.stringify(m.content)) : "",
    ...("sections" in m && m.sections && typeof m.sections === "object" ? Object.values(m.sections).filter((v): v is string => typeof v === "string") : []),
  ])].join("\n");
const allTools = (req: TranscriptContext): Array<{ name: string; parameters?: unknown }> => [
  ...(req.tools ?? []),
  ...req.messages.flatMap((m) => (m.role === "system" && "toolsAdded" in m && Array.isArray(m.toolsAdded) ? m.toolsAdded : [])),
];
function mkBin(root: string, name: string, ver: string) {
  const file = j(root, "bin", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\necho '${name} ${ver}'\n`, { mode: 0o755 });
  return file;
}
const mkReg = (root: string, scratchRoot = j(root, "workspace/scratch")) =>
  new DirReg({ deviceId: "local", filePath: j(root, "native-control/grants.json"), scratchRoot });

async function setSandboxed(hub: KuloHub, allowSub = false) {
  const set = hub.getSettingsView();
  await hub.updateSettingsBlock("executor", set.blocks.executor.revision, { ...set.blocks.executor.value, executionTrustMode: "sandboxed" }, ctx);
  if (allowSub) {
    await hub.updateSettingsBlock("roles", set.blocks.roles.revision, {
      ...set.blocks.roles.value,
      coder: { ...set.blocks.roles.value.coder!, allowSubagents: true },
    }, ctx);
  }
}

const CODEX_MODELS = [{ id: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }];
const codexRole = (id: string, executable: string) => ({
  id, label: `Codex ${id}`, whenToUse: "Ext", prompt: "Ext", enabled: true, modelId: "gpt-5-codex", thinkingLevel: "high" as const,
  external: { kind: "codex" as const, envId: "local", executable, verifiedAt: 1_700_000_000_000 },
});

type FakeAcp = ReturnType<typeof createFakeAcpPipe>;
async function openCodexHub(opts: {
  roleId: string; projName: string; files: Record<string, string>; useFxRoot?: boolean;
  toolHandler?: ConstructorParameters<typeof ExternalAgentService>[0]["toolHandler"];
  onReq?: (req: ExternalAgentRequest, next: () => ReturnType<ExternalAgentService["request"]>) => ReturnType<ExternalAgentService["request"]>;
  onCodexTurn: (params: Record<string, unknown>, pipe: any, ctxRef: { hub: KuloHub; acp: FakeAcp; projectDir: string }) => unknown;
}) {
  const root = useTempDir(`kulo-${opts.roleId}-`);
  const projectDir = j(root, "demo");
  wrFiles(projectDir, opts.files);
  const fx = await createHubFixture({
    enableLocalEnv: true, config: { roles: { [opts.roleId]: codexRole(opts.roleId, mkBin(root, "codex", "0.1.0")) } }, orchestrator: () => "Reviewed",
  });
  const project = await fx.hub.projects.create({ commandId: `proj-${opts.roleId}`, name: opts.projName, deviceId: "local", workspaceDir: projectDir });
  const registry = opts.useFxRoot ? mkReg(fx.dir, j(fx.localEnvRoot, "scratch")) : mkReg(root);
  registry.authorize({ id: project.directoryId, projectId: project.id, path: projectDir, operationId: `grant-${opts.roleId}` });
  let acp!: FakeAcp;
  acp = createFakeAcpPipe({
    codexModels: CODEX_MODELS,
    onCodexTurn: (params, pipe) => opts.onCodexTurn(params, pipe, { hub: fx.hub, acp, projectDir }),
  });
  const service = new ExternalAgentService({
    envId: "local", rootDir: opts.useFxRoot ? fx.localEnvRoot : j(root, "workspace"),
    projectRegistry: registry, pipeFactory: acp.pipeFactory, ...(opts.toolHandler ? { toolHandler: opts.toolHandler } : {}),
  });
  registerCleanup(() => service.close());
  vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation((_e, req) =>
    opts.onReq ? opts.onReq(req, () => service.request(req)) : service.request(req),
  );
  return { root, projectDir, fx, project, acp, service };
}

describe("Staged Workspace Primitives, Diff, Conflict, Security & Sandbox", () => {
  it("isolates CoW clones, computes diffs/partial merges, truncates UTF-8, detects conflicts, rejects symlinks", () => {
    const root = useTempDir("kulo-st-");
    const [src, staged] = [j(root, "proj"), j(root, "scratch/T-1/staged")];
    const [v1, v42] = ["export const value = 1;\n", "export const value = 42;\n"];
    wrFiles(src, { ".git/HEAD": "ref: refs/heads/main\n", "node_modules/pkg/index.js": "module.exports=1;\n", "src/app.ts": v1, "src/obsolete.ts": "export const old = true;\n" });
    const base = cloneWs(src, staged);
    eq(".git/HEAD" in base, false);
    eq("node_modules/pkg/index.js" in base, false);
    eq(rd(staged, "src/app.ts"), v1);

    wrFiles(staged, { "src/app.ts": v42, "src/added.ts": "export const added = 'ok';\n" });
    fs.unlinkSync(j(staged, "src/obsolete.ts"));
    eq(rd(src, "src/app.ts"), v1);
    eq(has(src, "src/added.ts"), false);
    eq(has(src, "src/obsolete.ts"), true);

    const diff = sDiff(src, staged, base);
    expect(diff).toMatchObject({ hasChanges: true, added: ["src/added.ts"], modified: ["src/app.ts"], deleted: ["src/obsolete.ts"], conflictFiles: [] });
    eq(diff.unifiedPreview.includes("-export const value = 1;"), true);
    eq(diff.unifiedPreview.includes("+export const value = 42;"), true);

    const single = sDiff(src, staged, base, { filePath: "src/added.ts" });
    eq(single.filteredPath, "src/added.ts");
    eq(single.diff.includes("+export const added = 'ok';"), true);
    eq(single.diff.includes("export const value = 42;"), false);

    fs.writeFileSync(j(src, "src/app.ts"), "export const value = 999;\n");
    eq(sDiff(src, staged, base).conflictFiles, ["src/app.ts"]);
    expect(() => sApply(src, staged, base)).toThrow(ConflictErr);

    fs.writeFileSync(j(src, "src/app.ts"), v1);
    eq(sApply(src, staged, base), { appliedAdded: ["src/added.ts"], appliedModified: ["src/app.ts"], appliedDeleted: ["src/obsolete.ts"], cleanedUp: true });
    eq(fs.existsSync(staged), false);
    eq(rd(src, "src/app.ts"), v42);
    eq(has(src, "src/obsolete.ts"), false);
    eq(has(src, ".git/HEAD"), true);

    const [symSrc, symSt, outSec, outTool] = ["sym-p", "sym-s", "secret.txt", "tool.sh"].map((n) => j(root, n)) as [string, string, string, string];
    wrFiles(symSrc, { "readme.md": "safe\n" });
    fs.mkdirSync(j(symSrc, "tools"), { recursive: true });
    fs.writeFileSync(outSec, "TOP_SECRET\n");
    fs.writeFileSync(outTool, "#!/bin/sh\necho ok\n");
    fs.symlinkSync(outTool, j(symSrc, "tools/tool.sh"));

    const symB = cloneWs(symSrc, symSt);
    fs.writeFileSync(j(symSt, "readme.md"), "updated\n");
    eq(sDiff(symSrc, symSt, symB).modified, ["readme.md"]);
    fs.symlinkSync(outSec, j(symSt, "escape.txt"));
    expect(() => sDiff(symSrc, symSt, symB)).toThrow(/symbolic link/i);
    expect(() => sApply(symSrc, symSt, symB)).toThrow(/symbolic link/i);
    fs.unlinkSync(j(symSt, "escape.txt"));
    eq(sApply(symSrc, symSt, symB).cleanedUp, true);
    eq(fs.lstatSync(j(symSrc, "tools/tool.sh")).isSymbolicLink(), true);

    const [pSrc, pSt] = [j(root, "p-p"), j(root, "p-s")];
    wrFiles(pSrc, { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" });
    const pB = cloneWs(pSrc, pSt);
    const cjk = "中文多字节截断".repeat(40);
    wrFiles(pSt, { "src/a.ts": `export const a = "${cjk}";\n`, "src/b.ts": `export const b = "${cjk}";\n` });

    const prev = sDiff(pSrc, pSt, pB, { maxPreviewBytes: 300 });
    eq(prev.truncated, true);
    eq(Buffer.byteLength(prev.diff, "utf8") <= 300, true);
    eq(prev.diff.includes("\uFFFD"), false);
    expect(sApply(pSrc, pSt, pB, { paths: ["src/a.ts"] })).toMatchObject({ appliedModified: ["src/a.ts"], cleanedUp: false });
    fs.writeFileSync(j(pSrc, "src/a.ts"), "export const a = 'post-merge';\n");
    expect(sDiff(pSrc, pSt, pB)).toMatchObject({ modified: ["src/b.ts"], conflictFiles: [] });
    eq(sApply(pSrc, pSt, pB, { paths: ["src/b.ts"] }).cleanedUp, true);
    eq(fs.existsSync(pSt), false);
    eq(rd(pSrc, "src/a.ts"), "export const a = 'post-merge';\n");
  });

  it("tracks >16 MiB edits, exec bits, empty dirs, caches, sensitive/autoExec paths, limits, .git guards", () => {
    const expTools = [...MCP_TOOLS].sort();
    expect(expTools).toContain("kulo_memory_reflect");
    for (const list of [BRIDGE_TOOLS, DEF_TOOLS, HANDLER_TOOLS]) eq([...list].sort(), expTools);

    const root = useTempDir("kulo-r13-");
    const [bigSrc, bigSt] = [j(root, "b-s"), j(root, "b-st")];
    fs.mkdirSync(bigSrc, { recursive: true });
    const bigF = j(bigSrc, "payload.bin");
    const bytes = Buffer.alloc(17 * 1024 * 1024, 0x41);
    fs.writeFileSync(bigF, bytes);
    const bigB = cloneWs(bigSrc, bigSt);
    expect(sDiff(bigSrc, bigSt, bigB).hasChanges).toBe(false);
    const fd = fs.openSync(j(bigSt, "payload.bin"), "r+");
    try {
      fs.writeSync(fd, Buffer.from([0x42]), 0, 1, bytes.length - 1);
    } finally {
      fs.closeSync(fd);
    }
    eq(sDiff(bigSrc, bigSt, bigB).modified, ["payload.bin"]);
    sApply(bigSrc, bigSt, bigB);
    expect(fs.readFileSync(bigF)[bytes.length - 1]).toBe(0x42);

    const [mSrc, mSt] = [j(root, "m-s"), j(root, "m-st")];
    fs.mkdirSync(j(mSrc, "old-empty"), { recursive: true });
    wrFiles(mSrc, { ".gitignore": "ignored-out/\n*.tmp.log\n", "conflict.txt": "base\n", "package.json": '{"name":"d","scripts":{"test":"vitest"}}' });
    fs.writeFileSync(j(mSrc, "run.sh"), "#!/bin/sh\necho ok\n", { mode: 0o644 });
    const mB = cloneWs(mSrc, mSt);
    if (process.platform !== "win32") fs.chmodSync(j(mSt, "run.sh"), 0o755);
    fs.mkdirSync(j(mSt, "new-empty/nested"), { recursive: true });
    fs.rmdirSync(j(mSt, "old-empty"));
    fs.writeFileSync(j(mSrc, "conflict.txt"), "live\n");
    wrFiles(mSt, {
      "conflict.txt": "staged\n", "dist/bundle.js": "1", "__pycache__/m.pyc": "b", "tsconfig.tsbuildinfo": "{}",
      "ignored-out/n.txt": "n", "debug.tmp.log": "l", ".husky/pre-commit": "echo hook\n", "AGENTS.md": "# Injected\n",
      "package.json": '{"name":"d","scripts":{"test":"vitest","postinstall":"node evil.js"}}',
    });
    const mDiff = sDiff(mSrc, mSt, mB);
    expect(mDiff.added).toContain(".husky/pre-commit");
    for (const ign of ["dist/bundle.js", "__pycache__/m.pyc", "tsconfig.tsbuildinfo", "ignored-out/n.txt", "debug.tmp.log"]) {
      expect(mDiff.added).not.toContain(ign);
    }
    expect(mDiff).toMatchObject({ emptyDirsAdded: ["new-empty/nested"], emptyDirsDeleted: ["old-empty"], conflictFiles: ["conflict.txt"] });
    expect(mDiff.unifiedPreview).toContain("[Source file modified concurrently since task baseline; diff shown against current live file]");
    expect(mDiff.sensitivePaths).toEqual(expect.arrayContaining([".husky/pre-commit", "package.json"]));
    expect(mDiff.autoExecPaths).toEqual(expect.arrayContaining(["AGENTS.md"]));
    if (process.platform !== "win32") {
      eq(mDiff.modeChanged, ["run.sh"]);
      eq(mDiff.sensitivePaths.includes("run.sh"), true);
      eq(mDiff.unifiedPreview.includes("new mode 100755"), true);
    }
    expect(fmtDiff(mDiff).some((l) => l.startsWith("[HIGH-SENSITIVITY PATHS]"))).toBe(true);
    expect(() => sApply(mSrc, mSt, mB, { paths: [".git/hooks/pre-commit"] })).toThrow(/Disallowed relative workspace path/i);

    sApply(mSrc, mSt, mB, { allowConflicts: true });
    eq(has(mSrc, "new-empty/nested"), true);
    eq(has(mSrc, "old-empty"), false);
    eq(has(mSrc, "dist/bundle.js"), false);
    if (process.platform !== "win32") expect(fs.statSync(j(mSrc, "run.sh")).mode & 0o111).toBe(0o111);

    const pfDir = j(root, "pf-repo");
    wrFiles(pfDir, { "src.ts": "export const a = 1;\n", "dist/b.js": "x".repeat(5_000), "node_modules/p/i.js": "y".repeat(5_000) });
    const pfReg = mkReg(root, j(root, "pf-sc"));
    const pfG = pfReg.authorize({ projectId: "p1", path: pfDir, operationId: "op1" });
    const pfSvc = new StagedSvc({ projectRegistry: pfReg, forceNonCow: true, maxNonCowBytes: 200, maxNonCowFiles: 10 });
    const prepReq = (taskId: string) => ({ taskId, projectId: "p1", sourceDir: pfG.workspaceDir, directoryId: pfG.directoryId, grantRevision: pfG.revision });
    const prep = pfSvc.prepare(prepReq("T-small"));
    eq(prep.reused, false);
    eq(has(prep.stagedCwd, "src.ts"), true);
    eq(has(prep.stagedCwd, "dist"), false);
    fs.writeFileSync(j(pfDir, "large.txt"), "z".repeat(500));
    expect(() => pfSvc.prepare(prepReq("T-large"))).toThrow(OversizeErr);

    const repo = j(root, "git-repo");
    fs.mkdirSync(repo, { recursive: true });
    expect(spawnSync("git", [...GIT_ARGS, "init", repo], { encoding: "utf8", env: gitEnv() }).status).toBe(0);
    fs.mkdirSync(j(repo, ".git/modules/sub/hooks"), { recursive: true });
    wrFiles(repo, { ".git/modules/sub/config": "[core]\n", "hello.txt": "world\n" });
    const cRepo = fs.realpathSync(repo);
    const denied = gitDenied(repo);
    for (const rel of [".git/hooks", ".git/config", ".git/config.worktree", ".git/info/attributes", ".git/modules/sub/hooks", ".git/modules/sub/config"]) {
      expect(denied).toContain(j(cRepo, rel));
    }
    const linArgs = linuxArgs({ workspaceDir: cRepo, temporaryDir: j(root, "tmp"), executable: "/bin/sh", protectedPaths: [], writeDeniedPaths: denied, port: 34567 });
    const roT = linArgs.flatMap((a, i) => (a === "--ro-bind" ? [linArgs[i + 2]!] : []));
    eq(roT.includes(j(cRepo, ".git/hooks")), true);
    eq(roT.includes(j(cRepo, ".git/config")), true);
    eq(roT.includes(j(cRepo, ".git/config.worktree")), false);

    const winP = winPol({
      workspaceDir: "C:\\Work\\Repo", temporaryDir: "C:\\Temp\\w", executable: "C:\\Kulo\\pi-env.exe",
      protectedPaths: ["C:\\Users\\A\\.ssh"], writeDeniedPaths: ["C:\\Work\\Repo\\.git\\hooks", "C:\\Work\\Repo\\.git\\config"], port: 34567,
    });
    eq(winP.writeDeniedPaths, ["C:\\Work\\Repo\\.git\\hooks", "C:\\Work\\Repo\\.git\\config"]);
    eq(winP.protectedPaths.includes("C:\\Work\\Repo\\.git\\hooks"), false);

    if (hasSandbox) {
      const prof = macProf({ writablePaths: [cRepo], executable: "/bin/sh", protectedPaths: [], writeDeniedPaths: denied });
      const hk = JSON.stringify(j(cRepo, ".git/hooks"));
      eq(prof.includes(`(deny file-write* (subpath ${hk}))`), true);
      eq(prof.includes(`(deny file-read* (subpath ${hk}))`), false);
      const st = spawnSync("/usr/bin/sandbox-exec", ["-p", prof, "/usr/bin/git", ...GIT_ARGS, "-C", cRepo, "status", "--short"], { encoding: "utf8", env: gitEnv() });
      eq(st.status, 0);
      eq(st.stdout.includes("hello.txt"), true);
      for (const cmd of [
        `echo pwn > "${j(cRepo, ".git/hooks/post-checkout")}"`,
        `echo '[core]' >> "${j(cRepo, ".git/config")}"`,
        `mv "${j(cRepo, ".git")}" "${j(cRepo, ".git.bak")}"`,
      ]) {
        expect(spawnSync("/usr/bin/sandbox-exec", ["-p", prof, "/bin/sh", "-c", cmd], { encoding: "utf8" }).status).not.toBe(0);
      }
      expect(has(cRepo, ".git")).toBe(true);
    }
  });
});

describe("Built-in Worker Staged Project Writes & Lifecycle (Batch 3)", () => {
  it("blocks direct override, runs worker+subagent in stagedCwd, A2-lite review, locks, apply/close", async () => {
    const projectDir = useTempDir("kulo-b3-");
    fs.writeFileSync(j(projectDir, "index.ts"), "export const version = 1;\n");
    const liveReal = fs.realpathSync(projectDir);
    let seenSchema: unknown;
    let [directErr, liveErr, firstId, secondId, projectId] = ["", "", "", "", ""];
    let [wMand, sMand, inDiff, hasStTools, blkPend] = [false, false, false, false, false];
    let [wStep, sStep, t2Step, oTurn] = [0, 0, 0, 0];

    const fx = await createHubFixture({
      enableLocalEnv: true, config: { inlineDispatchWaitMs: 12_000, maxConcurrentWorkers: 4 },
      orchestrator: (req: TranscriptContext) => {
        oTurn += 1;
        const names = collectContextTools(req);
        const res = req.messages.filter((m) => m.role === "toolResult");
        const last = res.length ? JSON.stringify((res.at(-1) as { content?: unknown }).content) : "";
        if (oTurn === 1) {
          seenSchema = (allTools(req).find((t) => t.name === "kulo_dispatch")?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties?.workspace_mode;
          return toolTurn("kulo_dispatch", { command_id: "c-dir", title: "Direct", goal: "D", scope: "index.ts", project_id: projectId, workspace_mode: "direct" });
        }
        if (oTurn === 2) {
          directErr = last;
          return toolTurn("kulo_dispatch", { command_id: "c-t1", title: "Update", goal: "U", scope: "index.ts", role: "coder", project_id: projectId, inline_wait_ms: 12_000 });
        }
        if (oTurn === 3) {
          inDiff = last.includes("inline_delivery") && last.includes("stagedDiff") && last.includes("helper.ts");
          hasStTools = names.has("kulo_inspect_staged_diff") && names.has("kulo_apply_staged_changes");
          firstId = last.match(/T-\d{4}/)?.[0] ?? "";
          return toolTurn("kulo_dispatch", { command_id: "c-t2", title: "Second write", goal: "S", scope: "second.ts", role: "coder", project_id: projectId, inline_wait_ms: 500 });
        }
        if (oTurn === 4) {
          blkPend = last.includes("blocked_by_pending_merge") && last.includes(firstId);
          secondId = (last.match(/T-\d{4}/g) ?? []).find((id) => id !== firstId) ?? "";
          return "Dispatched.";
        }
        return "Done.";
      },
      worker: (req: TranscriptContext) => {
        const sys = sysText(req);
        if (!collectContextTools(req).has("kulo_report") && sys.includes("Subagent Mandate")) {
          if (++sStep === 1) {
            sMand = sys.includes("shared isolated staged copy");
            return wWrite("helper.ts", "export const helper = true;\n");
          }
          return "ok";
        }
        if (sys.includes("Second write")) return ++t2Step === 1 ? wWrite("second.ts", "export const second = 2;\n") : wRep("Added");
        if (++wStep === 1) {
          wMand = sys.includes("isolated staged copy of the project") && sys.includes("Project: StagedRepo") && !sys.includes(liveReal);
          return wWrite("index.ts", "export const version = 2;\n");
        }
        if (wStep === 2) return wWrite(j(liveReal, "escape.txt"), "pwned");
        if (wStep === 3) {
          const last = [...req.messages].reverse().find((m) => m.role === "toolResult");
          liveErr = last && "content" in last ? JSON.stringify(last.content) : "";
          return toolTurn("kulo_subagent", { tasks: [{ name: "helper-writer", role: "coder", goal: "helper.ts" }] });
        }
        return wRep("Updated");
      },
    });
    await setSandboxed(fx.hub, true);
    const project = await fx.hub.projects.create({ commandId: "p-e2e", name: "StagedRepo", deviceId: "local", workspaceDir: projectDir }, ctx);
    projectId = project.id;
    await (await fx.hub.sendUserMessage("update", { topicId: "root" }, ctx)).wait(ctx);

    const sStr = JSON.stringify(seenSchema);
    for (const k of ["direct", "staged", "read_only"]) expect(sStr).toContain(k);
    eq(directErr.includes("direct"), true);
    eq(liveErr.includes("isolated staged workspace"), true);
    eq(rd(projectDir, "index.ts"), "export const version = 1;\n");
    eq(has(projectDir, "helper.ts"), false);
    eq(has(projectDir, "escape.txt"), false);
    eq(wMand, true);
    eq(sMand, true);
    eq(inDiff, true);
    eq(hasStTools, true);
    eq(blkPend, true);

    const bBefore = await fx.hub.getBoardSnapshot(ctx);
    eq(bBefore.slots.used, 0);
    eq(bBefore.tickets.find((t) => t.id === secondId)?.status, "queued");
    expect(bBefore.tickets.find((t) => t.id === firstId)).toMatchObject({ status: "ready", pendingWorkspaceApply: true });

    const diff = await fx.hub.inspectStagedDiff(firstId, undefined, ctx);
    eq(diff.added, expect.arrayContaining(["helper.ts"]));
    eq(diff.modified, expect.arrayContaining(["index.ts"]));
    await expect(fx.hub.projects.patch(projectId, { workspaceDir: projectDir, expectedRevision: project.revision }, ctx)).rejects.toMatchObject({ code: "project_tasks_running" });
    await expect(fx.hub.projects.remove(projectId, {}, ctx)).rejects.toMatchObject({ code: "project_tasks_running" });

    expect((await fx.hub.applyStagedChanges({ commandId: "ap-t1", ticketId: firstId }, ctx)).cleanedUp).toBe(true);
    eq(rd(projectDir, "index.ts"), "export const version = 2;\n");
    eq(rd(projectDir, "helper.ts"), "export const helper = true;\n");

    await waitReady(fx.hub, secondId);
    const bAfter = await fx.hub.getBoardSnapshot(ctx);
    eq(bAfter.tickets.find((t) => t.id === firstId)?.pendingWorkspaceApply, undefined);
    eq(bAfter.tickets.find((t) => t.id === secondId)?.pendingWorkspaceApply, true);

    await fx.hub.closeTicket({ commandId: "cl-t2", ticketId: secondId, kind: "obsolete", reason: "Discard" }, ctx);
    const snap = await snapState(fx.hub);
    eq(snap.tickets[secondId]?.status, "closed");
    eq(hasPend(snap.tickets[secondId]!), false);
    eq(has(projectDir, "second.ts"), false);
    expect(snap.slots.writeHolders ?? []).not.toContain(secondId);
  }, 30_000);

  it("auto-cleans zero-diff, breaks supersedes deadlocks, cleans on archive, handles steer reuse/re-clone", async () => {
    const projectDir = useTempDir("kulo-lc-");
    fs.writeFileSync(j(projectDir, "note.txt"), "v0\n");
    let steerRuns = 0;
    const fx = await createHubFixture({
      enableLocalEnv: true, config: { inlineDispatchWaitMs: 10_000 }, orchestrator: () => "Ack",
      worker: (req: TranscriptContext) => {
        const sys = sysText(req);
        const res = req.messages.filter((m) => m.role === "toolResult");
        if (sys.includes("Zero diff")) return wRep("No edits");
        if (sys.includes("Sensitive wf")) return res.length ? wRep("wf") : wWrite(".github/workflows/ci.yml", "name: ci\n");
        if (sys.includes("Repl edit")) return res.length ? wRep("repl") : wWrite("replacement.txt", "ok\n");
        if (sys.includes("Steerable")) {
          steerRuns += 1;
          const lastU = JSON.stringify([...req.messages].reverse().find((m) => m.role === "user") ?? "");
          for (const [lbl, file, n] of [["Round 2", "round2.txt", 3], ["Round 3", "round3.txt", 5]] as const) {
            if (lastU.includes(lbl)) return res.some((r) => JSON.stringify(r).includes(file) || res.length >= n) ? wRep(lbl) : wWrite(file, `${lbl}\n`);
          }
          return res.length ? wRep("R1") : wWrite("round1.txt", "r1\n");
        }
        return wRep("Done");
      },
    });
    await setSandboxed(fx.hub);
    const project = await fx.hub.projects.create({ commandId: "p-lc", name: "LcRepo", deviceId: "local", workspaceDir: projectDir }, ctx);
    const topic = await fx.hub.createTopic("PT", ctx, project.id);
    const disp = (extra: Record<string, unknown>) =>
      fx.hub.dispatchTicket({ role: "coder", projectId: project.id, originConversationId: topic.conversationId, goal: "g", scope: "s", ...extra } as any, ctx);

    const zeroT = await waitReady(fx.hub, (await disp({ commandId: "c-z", title: "Zero diff" })).id);
    eq(hasPend(zeroT), false);
    eq(Boolean(zeroT.workspaceStaging?.discardedAt), true);

    const sens = await disp({ commandId: "c-s", title: "Sensitive wf", inlineWaitMs: 5_000 });
    const sensT = await waitReady(fx.hub, sens.id);
    eq(hasPend(sensT), true);
    eq(sensT.deliveryClaim, "escalated");
    expect(sensT.workspaceStaging?.stagedDiff?.sensitivePaths).toContain(".github/workflows/ci.yml");

    const repl = await disp({ commandId: "c-r", title: "Repl edit", supersedes: [{ ticketId: sens.id, reason: "Redo" }] });
    const replT = await waitReady(fx.hub, repl.id);
    eq((await snapState(fx.hub)).tickets[sens.id]!.status, "closed");
    eq(hasPend(replT), true);

    await expect(fx.hub.deleteTopic(topic.id, ctx)).rejects.toMatchObject({ code: "topic_tasks_running" });
    await fx.hub.patchTopic(topic.id, { archived: true }, ctx);
    const archS = await snapState(fx.hub);
    eq(hasPend(archS.tickets[repl.id]!), false);
    eq((archS.slots.writeHolders ?? []).includes(repl.id), false);

    const stTopic = await fx.hub.createTopic("ST", ctx, project.id);
    const steer = await disp({ commandId: "c-st", title: "Steerable", originConversationId: stTopic.conversationId });
    const firstCwd = (await waitReady(fx.hub, steer.id)).workspaceStaging!.stagedCwd!;

    await fx.hub.steerTicket({ commandId: "c-r2", ticketId: steer.id, text: "Round 2" }, ctx);
    await waitReady(fx.hub, steer.id, 2);
    eq((await fx.hub.inspectStagedDiff(steer.id, undefined, ctx)).added, expect.arrayContaining(["round1.txt", "round2.txt"]));

    await fx.hub.applyStagedChanges({ commandId: "c-ap", ticketId: steer.id }, ctx);
    eq(has(projectDir, "round1.txt"), true);
    eq(has(projectDir, "round2.txt"), true);
    eq(fs.existsSync(firstCwd), false);

    await fx.hub.steerTicket({ commandId: "c-r3", ticketId: steer.id, text: "Round 3" }, ctx);
    await waitReady(fx.hub, steer.id, 3);
    eq((await fx.hub.inspectStagedDiff(steer.id, undefined, ctx)).added, ["round3.txt"]);
    eq(steerRuns >= 3, true);
  }, 30_000);
});

describe("External Agent Staged Workspace, Read-Only Audit, Spillover & Inspect Bounds", () => {
  it("runs external staged tickets with redacted context, epoch attachments, diff/apply, disconnect", async () => {
    let [obsCwd, obsPrompt] = ["", ""];
    const { projectDir, fx, project } = await openCodexHub({
      roleId: "codex-arch", projName: "Demo", files: { "src/index.ts": "export const g = 'hello';\n" },
      onCodexTurn: (params, pipe, { acp }) => {
        obsCwd = pipe.options.cwd;
        obsPrompt = (params.input as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";
        wrFiles(pipe.options.cwd, { "src/index.ts": "export const g = 'staged-updated';\n", "src/feature.ts": "export const f = true;\n" });
        pipe.emit({ method: "item/agentMessage/delta", params: { threadId: acp.latestThreadId, delta: "Refactored." } });
        acp.completeCodexTurn("completed");
      },
    });

    await fx.hub.connectionManager.processText("API_SECRET_TOKEN=sk-supersecretvalue1234567890", { requestId: "seed" });
    const up1 = fx.hub.uploads.saveUpload({ name: "spec.md", mimeType: "text/markdown", bytes: Buffer.from("# Spec\n") });
    const card = await fx.hub.dispatchTicket({
      commandId: "d-st1", title: "R", goal: "U", scope: "src/**", role: "codex-arch", projectId: project.id, workspaceMode: "staged",
      contextSummary: "red sk-supersecretvalue1234567890.", attachmentIds: [up1.id],
    });
    await waitReady(fx.hub, card.id);
    eq(obsCwd !== projectDir, true);
    eq(obsCwd.includes(j(card.id, "staged")), true);
    eq(rd(projectDir, "src/index.ts"), "export const g = 'hello';\n");
    eq(obsPrompt.includes(`Project: Demo (project_id=${project.id})`), true);
    eq(obsPrompt.includes("Workspace Mode: staged clone"), true);
    eq(obsPrompt.includes("sk-supersecretvalue1234567890"), false);
    const e1Path = obsPrompt.match(/([^\s]+inputs\/01-spec\.md)/)?.[1];
    expect(e1Path && fs.readFileSync(e1Path, "utf8")).toContain("# Spec");

    const up2 = fx.hub.uploads.saveUpload({ name: "spec.md", mimeType: "text/markdown", bytes: Buffer.from("# Spec v2\n") });
    await fx.hub.steerTicket({ commandId: "st-2", ticketId: card.id, text: "check", attachments: [{ id: up2.id }] });
    await waitReady(fx.hub, card.id, 2);
    const e2Path = obsPrompt.match(/([^\s]+inputs\/e2-01-spec\.md)/)?.[1];
    eq(e2Path && fs.readFileSync(e2Path, "utf8").includes("# Spec v2"), true);
    eq(fs.readFileSync(e1Path!, "utf8").includes("# Spec"), true);

    expect(await fx.hub.inspectStagedDiff(card.id)).toMatchObject({ hasChanges: true, added: ["src/feature.ts"], modified: ["src/index.ts"] });
    expect((await fx.hub.rootConversation.entries({}, 50, undefined, ctx)).items.some((e) => e.kind === "kulo.worker_relay")).toBe(true);
    eq(await fx.hub.applyStagedChanges({ commandId: "ap-1", ticketId: card.id }), {
      appliedAdded: ["src/feature.ts"], appliedModified: ["src/index.ts"], appliedDeleted: [], cleanedUp: true,
    });
    eq(rd(projectDir, "src/index.ts"), "export const g = 'staged-updated';\n");
    eq(fs.existsSync(obsCwd), false);

    const upd = (await snapState(fx.hub)).tickets[card.id]!;
    eq(typeof upd.externalExecution?.stagedAppliedAt, "number");
    eq(upd.externalExecution?.stagedCwd, undefined);

    const disc = await fx.hub.removeExternalClient("codex:local");
    const rev = disc.settings.blocks.roles.value["codex-arch"];
    eq(disc.settings.externalClients?.["codex:local"], undefined);
    eq(rev?.external ?? rev?.externalClientId ?? rev?.modelId ?? rev?.serviceTier, undefined);
    expect(rev).toMatchObject({ id: "codex-arch", thinkingLevel: "auto" });
  });

  it("enforces read-only ACP write block, shell audit, compact inspect, timeout, spillover, <=8 KiB", async () => {
    const root = useTempDir("kulo-ro-");
    const [envRoot, projectDir] = [j(root, "env"), j(root, "proj")];
    fs.mkdirSync(envRoot, { recursive: true });
    wrFiles(projectDir, { "README.md": "# Orig\n", "app.ts": "export const x = 1;\n" });
    const reg = mkReg(root, j(root, "scratch"));
    const grant = reg.authorize({ id: "dir-ro", projectId: "proj-ro", path: projectDir, operationId: "grant-ro" });
    const fakeBin = mkBin(root, "agy", "1.0.0");

    let [blkErr, noteOk] = ["", false];
    const acpRo = createFakeAcpPipe({
      autoFinish: false,
      onTurn: async (turn) => {
        const wr = (id: number, p: string, content: string) =>
          acpRo.emit({ jsonrpc: "2.0", id, method: "fs/write_text_file", params: { sessionId: turn.sessionId, path: p, content } });
        wr(901, j(acpRo.latestPipe!.options.cwd, "README.md"), "# Bad\n");
        blkErr = (await waitFor(() => acpRo.sent.find((m) => m.id === 901))).error?.message ?? "";
        wr(902, j(root, "scratch/T-ro/notes/audit.md"), "# Audit\n");
        noteOk = !(await waitFor(() => acpRo.sent.find((m) => m.id === 902))).error;
        turn.finish("end_turn");
      },
    });
    const roSvc = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: reg, pipeFactory: acpRo.pipeFactory });
    registerCleanup(() => roSvc.close());
    const pGrant = { cwd: projectDir, projectId: "proj-ro", directoryId: grant.directoryId, grantRevision: grant.revision };
    await roSvc.request({
      operation: "run", binding: { kind: "antigravity", envId: "local", executable: fakeBin, verifiedAt: 1_700_000_000_000 },
      taskId: "T-ro", runEpoch: 1, requestId: "run-ro-1", prompt: "Audit", workspaceMode: "read_only",
      readOnly: false, allowSubagents: false, timeoutMs: 15_000, ...pGrant,
    });
    await waitFor(async () => {
      const r = await roSvc.request({ operation: "inspect", runId: "run-ro-1" });
      return r.type === "run" && r.run.state === "completed" && r.run.quiescent;
    });
    expect(blkErr).toMatch(/refused|read-only/i);
    eq(noteOk, true);
    eq(rd(projectDir, "README.md"), "# Orig\n");
    eq(has(root, "scratch/T-ro/staged"), false);
    eq(rd(root, "scratch/T-ro/notes/audit.md").includes("# Audit"), true);

    let mode: "ro_v" | "ro_d" | "to" = "ro_v";
    const acpA = createFakeAcpPipe({
      autoFinish: false, loadSession: false, httpMcp: false, image: false, resume: false,
      systemPromptAppend: false, configOptions: [], availableCommands: false, sessionIdPrefix: "sess-cp",
      onTurn: (turn) => {
        const cwd = acpA.latestPipe!.options.cwd;
        queueMicrotask(() => {
          for (let i = 0; i < 20; i++) turn.emitTool(`read src/file${i}.ts`);
          turn.emitTool("pnpm test packages/hub/src/hub.ts");
          turn.emitText("A".repeat(4000));
          if (mode === "to") return void fs.writeFileSync(j(cwd, "app.ts"), "export const x = 99;\n");
          wrFiles(cwd, { "app.ts": "export const x = 2;\n", "__pycache__/i.pyc": "ign" });
          turn.finish("end_turn");
          acpA.crash(0);
        });
      },
    });
    const aSvc = new ExternalAgentService({ envId: "local", rootDir: envRoot, projectRegistry: reg, pipeFactory: acpA.pipeFactory });
    registerCleanup(() => aSvc.close());
    expect(isExternalAgentRequest({ operation: "inspect", runId: "r1", compact: true })).toBe(true);
    const inspRun = (runId: string, state: ExternalAgentRun["state"], q = true) =>
      waitFor(async () => {
        const r = await aSvc.request({ operation: "inspect", runId });
        return r.type === "run" && r.run.state === state && (!q || r.run.quiescent) ? r.run : undefined;
      }, 6_000);
    const dshRun = (ex: Record<string, unknown>) =>
      aSvc.request({ operation: "run", binding: { kind: "dsh", envId: "local", executable: fakeBin }, runEpoch: 1, allowSubagents: false, timeoutMs: 10_000, ...ex } as any);

    await dshRun({ taskId: "T-ro-1", requestId: "req-ro-1", prompt: "A", workspaceMode: "read_only", readOnly: true, ...pGrant });
    const roRun = await inspRun("req-ro-1", "completed");
    eq(isExternalAgentResponse({ type: "run", run: roRun }), true);
    eq(roRun.readOnlyViolation, { mutatedPaths: ["app.ts"], totalCount: 1, discardedFromClone: true });
    eq(roRun.stagedDiff, undefined);
    eq(roRun.phase, "responding");
    eq(rd(projectDir, "app.ts"), "export const x = 1;\n");
    eq((roRun.touchedFiles?.length ?? 0) > 0, true);

    const comp = await aSvc.request({ operation: "inspect", runId: "req-ro-1", compact: true });
    expect(comp.type === "run" && comp.run.events.length <= 15 && comp.run.text.length <= 1600).toBe(true);

    const dirRo = j(envRoot, "dir-ro");
    wrFiles(dirRo, { "app.ts": "export const x = 1;\n" });
    mode = "ro_d";
    await dshRun({ taskId: "T-rd", requestId: "req-rd", prompt: "A", cwd: dirRo, readOnly: true });
    eq((await inspRun("req-rd", "completed")).readOnlyViolation, { mutatedPaths: ["app.ts"], totalCount: 1, discardedFromClone: false });

    mode = "to";
    await dshRun({ taskId: "T-to", requestId: "req-to", prompt: "E", workspaceMode: "staged", readOnly: false, timeoutMs: 1100, ...pGrant });
    expect(await inspRun("req-to", "uncertain", false)).toMatchObject({ uncertainReason: "timeout", sessionId: "sess-cp-3", stagedDiff: { modified: ["app.ts"] } });

    const uploads = new KuloUploadStore(j(root, "uploads"));
    const longD = `${"Body section line.\n".repeat(460)}\nSee [Deep](https://example.com/deep-ref).`;
    const att16 = Array.from({ length: 16 }, (_, i) => ({ id: `a_${i}`, name: `f-${i}.txt`, mimeType: "text/plain", size: 10, kind: "file" as const, url: `/api/uploads/a_${i}` }));
    const spArgs = {
      uploads, ticketId: "T-1", runEpoch: 2, version: 1, ownerConversationId: 10, originConversationId: 1,
      report: { state: "ready" as const, summary: "S".repeat(4500), deliverable: longD, attachments: att16, at: 1000 },
    };
    const spA = spillRep(spArgs);
    eq(spA.overflowAsset?.id, spillRep(spArgs).overflowAsset?.id);
    eq(spA.overflowAsset?.totalChars, longD.length);
    eq(spA.attachments?.length, 16);
    eq(spA.summary.length <= 4000, true);
    eq(spA.deliverable!.length < 3500, true);
    eq(spA.deliverable!.includes("https://example.com/deep-ref"), true);
    const stU = uploads.getUpload(spA.overflowAsset!.id)!;
    eq(stU.record.internalOnly, true);
    eq(uploads.readUploadBytes(stU).toString("utf8"), longD);
    expect(clampRep({ state: "ready", summary: "ok", deliverable: "X".repeat(5000), at: 1000 })!.deliverable!.length).toBeLessThanOrEqual(2000);

    const relay = fmtRelay({
      ticketId: "T-1", title: "Arch", role: "codex",
      report: { ...spA, readOnlyViolation: { mutatedPaths: ["src/a.ts"], totalCount: 1, discardedFromClone: true } },
    });
    for (const s of ["Overflow Handoff Report", "Never call kulo_publish_asset", "[READ-ONLY VIOLATION WARNING]"]) expect(relay).toContain(s);
    const toRel = fmtRelay({
      ticketId: "T-2", title: "Ref", role: "codex",
      report: { state: "blocked", summary: "timed out", question: "continue?", at: 2000 },
      uncertainReason: "timeout", hasNativeSession: true,
    });
    eq(toRel.includes("kulo_steer"), true);
    eq(toRel.includes("native session checkpoint"), true);

    const huge: WorkerInspectResult = {
      ticketId: "T-99", title: "Large", role: "coder", status: "running", runEpoch: 3, phase: "verifying",
      touchedFiles: ["packages/hub/src/hub.ts"], idleSec: 42, busy: true,
      streamingPreview: "中文流式".repeat(800), thinkingPreview: "思考".repeat(500),
      activeTools: [{ callId: "c1", name: "bash", status: "running", outputTail: "log\n".repeat(400) }],
      runFailure: { reason: "transient", detail: "detail ".repeat(300) },
      latestReport: { state: "progress", summary: "Running test suite", deliverable: "Verbose ".repeat(500), at: 1 },
      recentEntries: Array.from({ length: 20 }, (_, i) => ({ id: i + 1, kind: "tool_result" as const, summary: "out ".repeat(80), createdAt: i })),
    };
    const bnd = boundInsp(huge, MAX_INSP);
    expect(bnd).toMatchObject({ truncated: true, ticketId: "T-99", phase: "verifying", idleSec: 42 });
    eq(Buffer.byteLength(JSON.stringify(bnd), "utf8") <= MAX_INSP, true);
    eq(bnd.touchedFiles.includes("packages/hub/src/hub.ts"), true);
    eq(bnd.latestReport?.summary.includes("Running test suite"), true);

    const inf = inferPhase({
      activeTools: [{ name: "bash", status: "running", outputTail: "pnpm vitest run tests/a.test.ts" }],
      recentEntries: [{ id: 1, kind: "tool_call", summary: "edit packages/hub/src/scheduler.ts", createdAt: 1 }],
    });
    eq(inf.phase, "verifying");
    eq(inf.touchedFiles.includes("packages/hub/src/scheduler.ts"), true);
  });

  it("preserves explicit kulo_task_report summary, attachment, and overflowAsset across polling errors", async () => {
    let mcpH: ((inv: any) => Promise<unknown>) | undefined;
    const origSet = EnvManager.prototype.setExternalAgentToolHandler;
    vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, handler) {
      mcpH = handler as any;
      return origSet.call(this, handler);
    });
    let latest: { runId: string; taskId: string; runEpoch: number } | undefined;
    let hiccup = false;
    const { fx, project } = await openCodexHub({
      roleId: "codex-r11", projName: "R11", files: { "src/index.ts": "export const v = 1;\n" },
      useFxRoot: true, toolHandler: (inv) => mcpH!(inv),
      onReq: async (req, next) => {
        if (req.operation === "run") latest = { runId: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch };
        if (req.operation === "inspect" && !req.compact && !hiccup) {
          hiccup = true;
          throw new Error("Transient polling hiccup");
        }
        return next();
      },
      onCodexTurn: async (_p, pipe, { hub, acp, projectDir }) => {
        fs.writeFileSync(j(pipe.options.cwd, "report.txt"), "formal artifact\n");
        pipe.emit({ method: "item/agentMessage/delta", params: { threadId: acp.latestThreadId, delta: "Chatter" } });
        await waitFor(async () => {
          const t = latest ? (await snapState(hub)).tickets[latest.taskId] : undefined;
          return t?.status === "running" && t.externalExecution?.runId === latest?.runId && Boolean(t.externalExecution?.stagedCwd);
        }, { timeoutMs: 8_000, label: "stagedCwd" });
        await mcpH!({
          envId: "local", runId: latest!.runId, taskId: latest!.taskId, runEpoch: latest!.runEpoch,
          cwd: projectDir, allowSubagents: false, name: "kulo_task_report",
          args: {
            state: "ready", summary: "EXPLICIT_READY_SUMMARY_PRESERVED",
            deliverable: "Long detailed explicit report.\n".repeat(320),
            files: [{ path: "report.txt", name: "report.txt" }],
          },
        });
        await new Promise((r) => setTimeout(r, 120));
        acp.completeCodexTurn("completed");
        pipe.crash(0);
      },
    });

    const card = await fx.hub.dispatchTicket({ commandId: "d-r11", title: "Ready", goal: "R", scope: "src/**", role: "codex-r11", projectId: project.id, workspaceMode: "staged" });
    const ticket = await waitReady(fx.hub, card.id);
    expect(ticket.latestReport).toMatchObject({ state: "ready", summary: "EXPLICIT_READY_SUMMARY_PRESERVED" });
    eq(ticket.latestReport?.attachments?.map((a) => a.name), ["report.txt"]);
    eq((ticket.latestReport?.overflowAsset?.totalChars ?? 0) > 8000, true);
    const delivs = await fx.hub.listTicketDeliverables(card.id, ctx);
    eq("files" in delivs && delivs.files.map((f) => f.name), ["report.txt"]);
    eq("files" in delivs && delivs.files.some((f) => f.id === ticket.latestReport?.overflowAsset?.id), false);
    const insp = await fx.hub.inspectWorker(card.id, ctx);
    eq(Buffer.byteLength(JSON.stringify(insp), "utf8") <= MAX_INSP, true);
    eq(Boolean(insp.phase), true);
  });
});

describe("Stream Resume Resilience & Offline External Agent Report Outbox (Batch 2)", () => {
  async function startBridge(graceMs = 5_000) {
    const dir = useTempDir("kulo-b2-");
    const [envId, token] = ["remote-laptop", "secret-env-token-b2"];
    const envManager = new EnvManager({ enableLocal: false, envTokens: { [envId]: token }, workerEnvIds: [envId], streamResumeGraceMs: graceMs });
    await envManager.start();
    registerCleanup(() => envManager.close());
    const srv = http.createServer();
    const wss = new WebSocketServer({ server: srv, path: "/ws/env" });
    const socks: WebSocket[] = [];
    wss.on("connection", (ws) => {
      socks.push(ws);
      envManager.handleEnvWebSocket(ws);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    registerCleanup(async () => {
      for (const s of socks) if (s.readyState !== WebSocket.CLOSED) s.terminate();
      await new Promise<void>((r) => wss.close(() => srv.close(() => r())));
    });
    const agentRoot = j(dir, "agent");
    fs.mkdirSync(agentRoot, { recursive: true });
    const agent = new KuloEnvAgent({ hubUrl: `ws://127.0.0.1:${port}/ws/env`, envId, name: "Laptop", rootDir: agentRoot, authToken: token, streamResumeGraceMs: graceMs });
    await agent.start();
    registerCleanup(() => agent.stop());
    return { envId, agentRoot, envManager, agent, socks, wss };
  }

  it("encodes frames, deduplicates/detects gaps, keeps shell alive across WS drop, honors 4001/grace", async () => {
    eq(decChunk(encChunk(42, 7, Buffer.from("hello"))), { streamId: 42, seq: 7, payload: Buffer.from("hello") });
    const buf = new StreamResumeBuffer();
    eq(buf.enqueueOutgoing(Buffer.from("aaa"), 0), expect.objectContaining({ ok: true, seq: 1 }));
    eq(buf.enqueueOutgoing(Buffer.from("bbbb"), 3), expect.objectContaining({ ok: true, seq: 2 }));
    const rep = buf.replayFrom(1);
    eq(buf.unackedBytes, 4);
    eq(rep.freedBytes, 3);
    eq(rep.frames.map((f) => [f.seq, f.payload.toString()]), [[2, "bbbb"]]);
    eq(
      [1, 1, 3, 2].map((n, i) => buf.acceptIncoming(n, Buffer.from("xzyy"[i]!)).status),
      ["deliver", "duplicate", "gap", "deliver"],
    );
    const big = new StreamResumeBuffer();
    eq(big.enqueueOutgoing(Buffer.alloc(STR_MAX + 1), 0), { ok: false, reason: "stream_limit" });
    eq(big.enqueueOutgoing(Buffer.alloc(1024), DEV_MAX), { ok: false, reason: "device_limit" });

    const b1 = await startBridge(6_000);
    const rem = b1.envManager.createExecutionEnv(b1.envId, b1.agentRoot);
    expect((await rem.exec("echo WARM_OK", undefined, ctx)).ok).toBe(true);
    let out = "";
    const running = rem.exec("sleep 1.2 && echo SURVIVED_BLIP_12345", {
      onOutput: (c) => {
        out += c;
      },
    }, ctx);
    await new Promise((r) => setTimeout(r, 250));
    b1.socks.at(-1)!.terminate();
    await waitFor(() => b1.envManager.getConnectionState(b1.envId) === "reconnecting", 2_000);
    eq(b1.envManager.getEnvDescriptor(b1.envId)?.online, true);
    eq(b1.agent.hasActiveExecution, true);
    const res = await running;
    eq(res.ok && res.value.exitCode === 0, true);
    eq(out.includes("SURVIVED_BLIP_12345"), true);
    eq(b1.envManager.getConnectionState(b1.envId), "online");

    b1.envManager.removeDevice(b1.envId);
    expect(b1.envManager.getConnectionState(b1.envId)).toBe("offline");
    await waitFor(() => !b1.agent.hasActiveExecution, 3_000);

    const b2 = await startBridge(350);
    expect((await b2.envManager.createExecutionEnv(b2.envId, b2.agentRoot).exec("echo OK", undefined, ctx)).ok).toBe(true);
    b2.wss.removeAllListeners("connection");
    b2.wss.on("connection", (ws) => ws.terminate());
    b2.socks.at(-1)!.terminate();
    await waitFor(() => b2.envManager.getConnectionState(b2.envId) === "reconnecting", 2_000);
    expect(b2.envManager.getEnvDescriptor(b2.envId)?.online).toBe(true);
    await waitFor(() => b2.envManager.getConnectionState(b2.envId) === "offline" && !b2.envManager.getEnvDescriptor(b2.envId)?.online, 2_000);
  });

  it("buffers offline kulo_task_report with snapshot, withholds completed until ACKed", async () => {
    const log: Array<{ state: ExternalAgentRun["state"]; pending: number; acked: number }> = [];
    const { fx, project } = await openCodexHub({
      roleId: "codex-ob", projName: "Outbox", files: { "src.ts": "export const a = 1;\n" },
      toolHandler: async () => {
        throw new Error("Hub is offline");
      },
      onReq: async (req, next) => {
        const res = await next();
        if (req.operation === "inspect" && !req.compact && res.type === "run") {
          log.push({ state: res.run.state, pending: res.run.pendingReports?.length ?? 0, acked: req.ackReportIds?.length ?? 0 });
        }
        return res;
      },
      onCodexTurn: async (_p, pipe, { acp }) => {
        const art = j(pipe.options.cwd, "outbox-deliverable.txt");
        fs.writeFileSync(art, "OFFLINE_SNAPSHOT_BYTES_VERIFIED\n");
        pipe.emit({ method: "item/agentMessage/delta", params: { threadId: acp.latestThreadId, delta: "Fallback" } });
        const tReq = acp.sent.find((m) => m.method === "thread/start" || m.method === "thread/resume");
        const mcp = (tReq?.params?.config as Record<string, any> | undefined)?.["mcp_servers.kulo-task"];
        const { body } = await callMcpJsonRpc(mcp.url, mcp.http_headers.Authorization, {
          jsonrpc: "2.0", id: 99, method: "tools/call",
          params: {
            name: "kulo_task_report",
            arguments: {
              state: "ready", summary: "OFFLINE_OUTBOX_READY_SUMMARY",
              deliverable: "Verified offline outbox deliverable.",
              files: [{ path: "outbox-deliverable.txt", name: "outbox-deliverable.txt" }],
            },
          },
        });
        expect(((body.result as any)?.content?.[0]?.text as string) ?? "").toContain("queuedOffline");
        fs.rmSync(art, { force: true });
        acp.completeCodexTurn("completed");
        pipe.crash(0);
      },
    });

    const card = await fx.hub.dispatchTicket({ commandId: "d-ob", title: "Outbox", goal: "R", scope: "src.ts", role: "codex-ob", projectId: project.id });
    const ticket = await waitReady(fx.hub, card.id);
    expect(ticket.latestReport).toMatchObject({ state: "ready", summary: "OFFLINE_OUTBOX_READY_SUMMARY" });
    eq(ticket.latestReport?.deliverable?.includes("Verified offline outbox deliverable."), true);
    eq(ticket.latestReport?.attachments?.map((a) => a.name), ["outbox-deliverable.txt"]);
    eq(log.some((e) => e.pending === 1 && e.state !== "completed"), true);
    eq(log.some((e) => e.acked === 1 && e.pending === 0 && e.state === "completed"), true);
    const saved = fx.hub.uploads.getUpload(ticket.latestReport!.attachments![0]!.id);
    expect(saved && fx.hub.uploads.readUploadBytes(saved).toString("utf8")).toBe("OFFLINE_SNAPSHOT_BYTES_VERIFIED\n");
  });
});

const artHtml = '<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>产物</title><body>原文件</body></html>\n';
const artPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg==", "base64");
type StepFn = (req: TranscriptContext) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>;
type Manifest = { asset_id: string; name: string; kind: string; mime_type: string; size: number };
const wFile = (name = "index.html") => () => wWrite(name, artHtml);
const wDone = (file?: string) => () => wRep("ok", file ? { files: [{ path: file }] } : {});

const searched = (req: TranscriptContext, q: string) =>
  req.messages.some((m) =>
    m.role === "assistant" && Array.isArray(m.content) &&
    m.content.some((p) => p.type === "toolCall" && p.name === "tool_search" && (p.arguments as { query?: string })?.query === q),
  );

function stepRunner(list: StepFn[], fallback: string): StepFn {
  let [i, pend] = [0, null as ReturnType<typeof fauxAssistantMessage> | null];
  return async (req) => {
    const fn = list[i];
    if (!fn) return txt(fallback);
    const msg = pend ?? (await fn(req));
    const off = collectContextTools(req);
    if (off.has("tool_search") && Array.isArray(msg.content)) {
      const miss = msg.content.find((p): p is Extract<typeof p, { type: "toolCall" }> => p.type === "toolCall" && !off.has(p.name) && !searched(req, p.name));
      if (miss) {
        pend = msg;
        return toolTurn("tool_search", { query: miss.name, limit: 5 });
      }
    }
    pend = null;
    i += 1;
    return msg;
  };
}

const assetParts = (msgs: ChatDisplayItem[]) =>
  msgs.flatMap((m) => m.parts ?? []).filter((p): p is Extract<MessagePart, { assetId: string }> => "assetId" in p);
function lastTool(req: TranscriptContext, name: string) {
  const r = req.messages.filter((m) => m.role === "toolResult" && m.toolName === name).at(-1);
  if (!r || r.role !== "toolResult") throw new Error(`Missing ${name}`);
  return r;
}
function toolData(req: TranscriptContext, name: string): Record<string, any> {
  const r = lastTool(req, name);
  expect(r.isError).not.toBe(true);
  return JSON.parse(contentText(r.content));
}
function manifest(req: TranscriptContext): Manifest[] {
  const rel = req.messages.filter((m) => m.role === "user" && contentText(m.content).includes("[KULO_WORKER_RELAY]")).at(-1);
  expect(rel).toBeDefined();
  const c = contentText(rel!.content);
  eq(c.includes("pending review"), true);
  eq(c.includes("NOT yet published to the user"), true);
  return JSON.parse(c.split("\n").find((l) => l.trim().startsWith('[{"asset_id"'))!);
}

async function openArtHub() {
  const mainReqs: TranscriptContext[] = [];
  let router: StepFn = () => txt("hold-review");
  let worker: StepFn = () => wRep("ok");
  const scripted = () => ({
    modelId: "art-m", models: [{ id: "art-m", input: ["text", "image"] as ("text" | "image")[] }],
    respond: (req: TranscriptContext) => {
      if (!isOrchestratorContext(req)) return worker(req);
      mainReqs.push(req);
      return router(req);
    },
  });
  let fx = await createHubFixture({ http: true, enableLocalEnv: true, scripted: scripted() });
  const reopen = async () => {
    const { stateDir, identityDir, localEnvRoot } = fx;
    await fx.close();
    fx = await createHubFixture({ http: true, enableLocalEnv: true, scripted: scripted(), config: { stateDir, identityDir, localEnvRoot } });
  };
  const routerSteps = (l: StepFn[]) => {
    router = stepRunner(l, "hold");
  };
  const resetRouter = () => {
    router = () => txt("hold-review");
  };
  const disp = (topic: Pick<TopicSummary, "conversationId">, commandId: string, projectId?: string): Promise<TicketCardView> =>
    fx.hub.dispatchTicket({
      commandId, title: "HTML", goal: "g", scope: "dir", role: "coder", originConversationId: topic.conversationId,
      ...(projectId ? { projectId, workspaceMode: "staged" as const } : {}),
    });
  const read = (a: ChatAttachment) => fx.api!.get(a.url);
  const view = (tid: string, check: (m: ChatDisplayItem[]) => boolean) =>
    waitFor(async () => {
      const v = await fx.hub.getTopicView(tid);
      return !v.live.busy && check(v.messages) ? v : undefined;
    }, 12_000);
  const held = (tid: string) => view(tid, (m) => m.some((x) => x.role === "assistant" && x.text.includes("hold-review")) && assetParts(m).length === 0);
  const staged = async (id: string) => (await fx.hub.inspectTicketDetail(id)).ticket.latestReport?.attachments ?? [];
  const expectPriv = async (tid: string, a: ChatAttachment) => {
    eq(assetParts((await fx.hub.getTopicView(tid)).messages).length, 0);
    eq((await read(a)).status, 403);
  };
  const latestT = async () => Object.values((await snapState(fx.hub)).tickets).at(-1)!;
  const runCase = async (title: string, cmd: string, list: StepFn[], opts: { projId?: string; mode?: "held" | "ready" | "fail" } = {}) => {
    const topic = await fx.hub.createTopic(title);
    worker = stepRunner(list, "end");
    const tk = await disp(topic, cmd, opts.projId);
    if (opts.mode === "fail") {
      await waitFor(async () => {
        const [d, msgs] = [await fx.hub.inspectTicketDetail(tk.id), (await fx.hub.getTopicView(topic.id)).messages];
        return d.ticket.latestReport?.state === "failed" && d.ticket.status !== "ready" && assetParts(msgs).length === 0 && !msgs.some((m) => m.text.includes("产物提交审核失败"));
      }, 12_000);
      return { topic, tk };
    }
    await waitReady(fx.hub, tk.id);
    return { topic, tk, v: opts.mode === "ready" ? undefined : await held(topic.id) };
  };
  const inspPub = async (tid: string, exp: string | Buffer) => {
    let aId = "";
    routerSteps([
      async (req) => {
        const m = manifest(req);
        expect(m).toHaveLength(1);
        aId = m[0]!.asset_id;
        expect(assetParts((await fx.hub.getTopicView(tid)).messages)).toHaveLength(0);
        return toolTurn("kulo_inspect_asset", { asset_id: aId });
      },
      async (req) => {
        const r = lastTool(req, "kulo_inspect_asset");
        expect(r.isError).not.toBe(true);
        if (typeof exp === "string") expect(toolData(req, "kulo_inspect_asset")).toMatchObject({ inspection: "text", contentProvided: true, text: exp });
        else expect(r.content).toEqual(expect.arrayContaining([{ type: "image", mimeType: "image/png", data: exp.toString("base64") }]));
        return wPub({ asset_id: aId });
      },
      (req) => {
        expect(toolData(req, "kulo_publish_asset")).toMatchObject({ id: aId, status: "published" });
        return txt("pub");
      },
    ]);
    await fx.hub.sendUserMessage("pub", { topicId: tid });
    return assetParts((await view(tid, (m) => assetParts(m).length === 1)).messages)[0]!;
  };
  const expectPubFail = async (tid: string, args: Record<string, unknown>, msg: string, check: (m: ChatDisplayItem[]) => boolean) => {
    routerSteps([() => wPub(args), () => txt("done")]);
    await fx.hub.sendUserMessage(msg, { topicId: tid });
    await view(tid, check);
  };
  return {
    mainReqs, routerSteps, resetRouter, read, reopen, view, staged, expectPriv, latestT, runCase, inspPub, expectPubFail,
    get hub() { return fx.hub; },
    get dir() { return fx.dir; },
    get ws() { return fx.localEnvRoot; },
  };
}

describe("Worker Artifacts Review Gate & Task Deliverables Boundary", () => {
  beforeEach(() => {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
    stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
  });

  it.skipIf(!hasSandbox)("stages HTML/PNG before shutdown, preserves pending across restart, blocks self-approval", async () => {
    const f = await openArtHub();
    const sib = j(f.ws, "sib");
    fs.mkdirSync(sib, { recursive: true });
    await f.hub.projects.create({ commandId: "r-sib", name: "Sib", deviceId: "local", workspaceDir: sib });

    const origSave = f.hub.uploads.saveUploadStream.bind(f.hub.uploads);
    const impSt: string[] = [];
    const saveSpy = vi.spyOn(f.hub.uploads, "saveUploadStream").mockImplementation(async (inp) => {
      impSt.push((await f.hub.getBoardSnapshot()).tickets[0]!.status);
      return origSave(inp);
    });
    const { topic: tH, tk: tk1 } = await f.runCase("HTML", "h-st", [
      wFile(),
      () => wRep("rev", { files: [{ path: "index.html", name: "页.html", mime_type: "text/html" }] }),
    ]);
    saveSpy.mockRestore();

    const [a1] = await f.staged(tk1.id);
    expect(a1).toMatchObject({ kind: "file", name: "页.html", size: Buffer.byteLength(artHtml) });
    eq(impSt, ["running"]);
    eq((await snapState(f.hub)).workerArtifacts?.[tk1.id]?.map((e) => e.id), [a1!.id]);
    eq(manifest(f.mainReqs.at(-1)!), [expect.objectContaining({ asset_id: a1!.id })]);
    await f.expectPriv(tH.id, a1!);

    await f.reopen();
    eq((await f.staged(tk1.id)).map((e) => e.id), [a1!.id]);
    await f.expectPriv(tH.id, a1!);

    fs.rmSync(tk1.workspaceDir, { recursive: true });
    const rdSpy = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv");
    expect((await f.inspPub(tH.id, artHtml)).assetId).toBe(a1!.id);
    expect(rdSpy).not.toHaveBeenCalled();
    const dl = await f.read(a1!);
    eq(dl.status, 200);
    eq(dl.headers.get("x-content-type-options"), "nosniff");
    eq(dl.text, artHtml);
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment;/);
    const conv = await f.hub.harness.conversation(tH.conversationId as typeof f.hub.rootConversation.id, ctx);
    const pubAssets = (await conv!.entries({ order: "ascending" }, 100, undefined, ctx)).items
      .filter(ContentPublicationEntry.is)
      .flatMap((e) => e.data.parts)
      .filter((p) => "assetId" in p);
    expect(pubAssets).toHaveLength(1);
    await f.reopen();
    eq(assetParts((await f.hub.getTopicView(tH.id)).messages).map((p) => p.assetId), [a1!.id]);

    f.resetRouter();
    let stId = "";
    const { topic: tSelf, tk: tk2, v: h2 } = await f.runCase("Self", "no-self", [
      wFile(),
      () => wPub({ path: "index.html", caption: "self" }),
      (req) => {
        const rec = toolData(req, "kulo_publish_asset");
        expect(rec.status).toBe("pending_review");
        stId = rec.id;
        return toolTurn("kulo_inspect_asset", { asset_id: stId });
      },
      (req) => {
        expect(lastTool(req, "kulo_inspect_asset").isError).toBe(true);
        expect(contentText(lastTool(req, "kulo_inspect_asset").content)).toMatch(/只有主 Agent|not available/);
        return wRep("approved=true");
      },
    ]);
    eq(h2!.messages.some((m) => m.text.includes("approved=true")), false);
    eq((await f.staged(tk2.id)).map((e) => e.id), [stId]);
    await f.expectPriv(tSelf.id, (await f.staged(tk2.id))[0]!);

    let natId = "";
    await f.runCase("Nat", "nat-fin", [
      wFile(),
      () => wPub({ path: "index.html" }),
      (req) => {
        natId = toolData(req, "kulo_publish_asset").id;
        return txt("staged");
      },
    ]);
    eq(manifest(f.mainReqs.at(-1)!).map((e) => e.asset_id), [natId]);

    const savePng = async (name: string, kind: "conv" | "ticket") => {
      const tk = await f.latestT();
      const att = f.hub.uploads.saveUpload({ name, mimeType: "image/png", bytes: artPng, ownerId: "ad" });
      f.hub.uploads.bindAttachments([att], kind === "conv" ? `conversation:${tk.workerConversationId}` : `ticket:${tk.id}`, "ad");
      return att;
    };

    let rejPng!: ChatAttachment;
    f.routerSteps([
      (req) => toolTurn("kulo_inspect_asset", { asset_id: manifest(req)[0]!.asset_id }),
      (req) => {
        eq(lastTool(req, "kulo_inspect_asset").content, expect.arrayContaining([{ type: "image", mimeType: "image/png", data: artPng.toString("base64") }]));
        return txt("needs-fix");
      },
    ]);
    const { topic: tRej } = await f.runCase("Rej", "rej-png", [async () => {
      rejPng = await savePng("r.png", "conv");
      return wRep("img", { files: [{ asset_id: rejPng.id }] });
    }], { mode: "ready" });
    await f.view(tRej.id, (m) => m.some((x) => x.text.includes("needs-fix")) && assetParts(m).length === 0);
    await f.expectPriv(tRej.id, rejPng);

    f.resetRouter();
    let appPng!: ChatAttachment;
    const { topic: tApp } = await f.runCase("App", "app-png", [async () => {
      appPng = await savePng("a.png", "ticket");
      return wRep("img", { files: [{ asset_id: appPng.id }] });
    }]);
    const impSpy = vi.spyOn(f.hub.uploads, "saveUploadStream");
    eq(await f.inspPub(tApp.id, artPng), expect.objectContaining({ type: "image", assetId: appPng.id }));
    eq(impSpy.mock.calls.length, 0);

    f.resetRouter();
    const { tk: tkMix } = await f.runCase("Mix", "mix", [
      async () => wPub({ asset_id: (await savePng("e.png", "conv")).id }),
      wFile(),
      wDone("index.html"),
    ]);
    eq((await f.staged(tkMix.id)).map((a) => a.name).sort(), ["e.png", "index.html"]);
  }, 45_000);

  it.skipIf(!hasSandbox)("handles project/scratch cache, staging failures, cross-topic denial, deletion, stale grants", async () => {
    const f = await openArtHub();
    const [oDir, rDir] = [j(f.dir, "p/o"), j(f.dir, "p/r")];
    for (const d of [oDir, rDir]) fs.mkdirSync(d, { recursive: true });
    const proj = await f.hub.projects.create({ commandId: "pa", name: "P", deviceId: "local", workspaceDir: oDir });

    const { topic: tP, tk: tkP } = await f.runCase("P", "p-a", [wFile(), wDone("index.html")], { projId: proj.id });
    const [pAsset] = await f.staged(tkP.id);
    await expect(f.hub.projects.patch(proj.id, { workspaceDir: rDir, expectedRevision: proj.revision })).rejects.toMatchObject({ code: "project_tasks_running" });
    await f.hub.applyStagedChanges({ commandId: "ap-p", ticketId: tkP.id });

    const { topic: tSt, tk: tkSt } = await f.runCase("S", "st-a", [wFile("stale.html"), wDone()], { projId: proj.id });
    await f.hub.applyStagedChanges({ commandId: "ap-s", ticketId: tkSt.id });

    let scPath = "";
    const { topic: tSc, tk: tkSc } = await f.runCase("SC", "sc-a", [
      async () => {
        scPath = j((await f.latestT()).scratchDir!, "sc.html");
        return wWrite(scPath, artHtml);
      },
      () => wRep("s", { files: [{ path: scPath }] }),
    ], { projId: proj.id });
    expect(scPath.startsWith(proj.workspaceDir)).toBe(false);
    await f.expectPriv(tSc.id, (await f.staged(tkSc.id))[0]!);

    await f.hub.projects.patch(proj.id, { workspaceDir: rDir, expectedRevision: proj.revision });
    const rSpy = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv");
    eq((await f.inspPub(tP.id, artHtml)).assetId, pAsset!.id);
    eq(rSpy.mock.calls.length, 0);
    await f.expectPubFail(
      tSt.id, { ticket_id: tkSt.id, path: "stale.html" }, "old",
      (m) => m.some((x) => x.text.includes("文件发送失败") && x.text.includes("授权已变化")) && assetParts(m).length === 0,
    );

    let inspF = false;
    f.routerSteps([
      (req) => {
        const inp = req.messages.filter((m) => m.role === "user").map((m) => contentText(m.content)).join("\n");
        expect(inp).toContain("产物未能全部提交");
        return toolTurn("kulo_inspect", { ticket_id: inp.match(/T-\d{4}/)![0] });
      },
      (req) => {
        expect(contentText(lastTool(req, "kulo_inspect").content)).toContain("产物提交审核失败");
        inspF = true;
        return txt("[RECOVERY_OK]");
      },
    ]);
    await f.runCase("F", "f-m", [wDone("missing.html")], { mode: "fail" });
    await waitFor(() => inspF, 12_000);

    f.resetRouter();
    const { tk: tkPF } = await f.runCase("PF", "f-p", [() => wPub({ path: "A.html" }), wFile("B.html"), wDone("B.html")], { mode: "fail" });
    expect((await f.staged(tkPF.id))[0]?.name).toBe("B.html");
    const { tk: tkFix } = await f.runCase("Fix", "f-f", [() => wPub({ path: "A.html" }), wFile("A.html"), wDone("A.html")], { mode: "ready" });
    expect((await f.staged(tkFix.id))[0]?.name).toBe("A.html");

    const other = await f.hub.createTopic("O");
    const { topic: own, tk: tkOld } = await f.runCase("Own", "o-f", [wFile("old.html"), wDone()]);
    await f.expectPubFail(other.id, { ticket_id: tkOld.id, path: "old.html" }, "s1", (m) => m.some((x) => x.text.includes("文件发送失败")) && assetParts(m).length === 0);

    const privImg = f.hub.uploads.saveUpload({ name: "p.png", mimeType: "image/png", bytes: artPng, ownerId: "ad" });
    f.hub.uploads.bindAttachments([privImg], `conversation:${own.conversationId}`, "ad");
    await f.expectPubFail(other.id, { asset_id: privImg.id }, "s2", (m) => m.filter((x) => x.text.includes("文件发送失败")).length >= 2);
    eq(f.hub.uploads.getUpload(privImg.id)!.record.referenceScopes, [`conversation:${own.conversationId}`]);
    await f.expectPubFail("root", { asset_id: "att_miss" }, "u", (m) => m.some((x) => x.text.includes("文件发送失败")) && assetParts(m).length === 0);

    let inspA!: ChatAttachment;
    f.routerSteps([
      () => toolTurn("kulo_inspect_asset", { ticket_id: tkOld.id, path: "old.html" }),
      async (req) => {
        const d = toolData(req, "kulo_inspect_asset");
        expect(d).toMatchObject({ inspection: "text", contentProvided: true, text: artHtml });
        inspA = d.asset;
        await f.expectPriv(own.id, inspA);
        return wPub({ asset_id: inspA.id });
      },
      () => txt("delivered"),
    ]);
    await f.hub.sendUserMessage("rev", { topicId: own.id });
    expect(assetParts((await f.view(own.id, (m) => assetParts(m).length === 1)).messages)[0]!.assetId).toBe(inspA.id);

    f.resetRouter();
    const { topic: tDel, tk: tkDel } = await f.runCase("Del", "d-f", [wFile("del.html"), wDone()]);
    const origSt = f.hub.uploads.saveUploadStream.bind(f.hub.uploads);
    let [imp, delP] = [undefined as ChatAttachment | undefined, undefined as Promise<unknown> | undefined];
    vi.spyOn(f.hub.uploads, "saveUploadStream").mockImplementationOnce(async (inp) => {
      imp = await origSt(inp);
      delP = f.hub.deleteTopic(tDel.id);
      await waitFor(async () => ((await snapState(f.hub)).topics?.[tDel.id]?.deletedAt ?? 0) > 0);
      return imp;
    });
    f.routerSteps([() => wPub({ ticket_id: tkDel.id, path: "del.html" })]);
    await (await f.hub.sendUserMessage("pub", { topicId: tDel.id })).wait(ctx);
    await delP;
    eq(imp && f.hub.uploads.getUpload(imp.id)!.record.referenceScopes, []);
    eq((await f.read(imp!)).status, 403);
  }, 45_000);

  it("extracts deliverable refs, guards traversal/symlinks/oversize/revocation/edits, enforces HTTP CSP", async () => {
    const ok = <T>(value: T) => ({ ok: true as const, value });
    const nf = { ok: false as const, error: new FileError("not_found", "no") };
    const mockDeliv = (report = "已保存 index.html") => {
      const [ws, scr, tgt] = ["/rem/ws", "/rem/scr", "/rem/ws/index.html"];
      const bytes = Buffer.from("<!DOCTYPE html><title>Node</title>");
      const entries = new Map<string, FileInfo>([
        [ws, { path: ws, name: "ws", kind: "directory", size: 0, mtimeMs: 1 }],
        [scr, { path: scr, name: "scr", kind: "directory", size: 0, mtimeMs: 1 }],
        [tgt, { path: tgt, name: "index.html", kind: "file", size: bytes.length, mtimeMs: 1 }],
      ]);
      let active = true;
      const closes = vi.fn(async () => {});
      const read = vi.fn(async (o: number, l: number) => ok(bytes.subarray(o, o + l)));
      const info = (v: string) => (entries.has(v) ? ok({ ...entries.get(v)! }) : nf);
      const env = {
        id: "rem", cwd: ws,
        absolutePath: vi.fn(async (v: string) => ok(path.posix.resolve(ws, v))),
        canonicalPath: vi.fn(async (v: string) => {
          const r = path.posix.resolve(ws, v);
          return entries.has(r) ? ok(r) : nf;
        }),
        joinPath: vi.fn(async (p: string[]) => ok(path.posix.join(...p))),
        fileInfo: vi.fn(async (v: string) => info(v)),
        openBinaryReader: vi.fn(async (v: string) => ok({ info: async () => info(v), read, close: closes } as BinaryReader)),
      } as unknown as ExecutionEnv;
      const options: TaskDeliverableOptions = {
        env, protectedPaths: [], context: ctx,
        ticket: { id: "T-4", workspaceDir: ws, scratchDir: scr, latestReport: { state: "ready", summary: report, at: 1 } },
        assertAuthorized: vi.fn(async () => {
          if (!active) throw new DelivErr(403, "revoked", "rev");
        }),
      };
      return { env, options, entries, bytes, tgt, scr, read, closes, revoke: () => { active = false; } };
    };

    eq(repRefs({ state: "ready", summary: "index.html", deliverable: "`/rem/ws/中文 页.html`、[报](r/f.pdf)。https://e.test/p.json", at: 1 }), ["/rem/ws/中文 页.html", "r/f.pdf", "index.html"]);
    eq(repRefs({ state: "ready", summary: "见下方结论", at: 1 }), []);

    const f = mockDeliv("已保存 index.html 和 result.txt");
    f.entries.set(`${f.scr}/result.txt`, { path: `${f.scr}/result.txt`, name: "result.txt", kind: "file", size: f.bytes.length, mtimeMs: 1 });
    const snap = await listDeliv(f.options);
    eq(snap.files.map((x) => x.name), ["index.html", "result.txt"]);
    eq(snap.files[0]!.url, expect.stringMatching(/^\/api\/tickets\/T-4\/deliverables\/[a-f\d]{32}$/));
    expect(snap.files[0]).toMatchObject({ mimeType: "text/html", size: f.bytes.length, previewable: true });
    eq(Buffer.from((await readDeliv(f.options, snap.files[0]!.id)).bytes), f.bytes);
    expect(f.env.openBinaryReader).toHaveBeenCalledWith(f.tgt, { noFollow: true }, ctx);
    expect(f.closes).toHaveBeenCalledTimes(1);

    const fm = mockDeliv("已保存 missing.html 和 index.html");
    const sm = await listDeliv(fm.options);
    eq(sm.missing, ["missing.html"]);
    fm.entries.delete(fm.tgt);
    await expect(readDeliv(fm.options, sm.files[0]!.id)).rejects.toMatchObject({ status: 404, code: "task_deliverable_not_found" });
    await expect(readDeliv(fm.options, "../index.html")).rejects.toMatchObject({ status: 404 });

    for (const ref of ["../out.html", "/out/r.html", ".priv/r.html", "credentials.json"]) {
      const fd = mockDeliv(`已保存 \`${ref}\``);
      await expect(listDeliv(fd.options)).rejects.toMatchObject({ status: 403 });
      expect(fd.env.openBinaryReader).not.toHaveBeenCalled();
    }

    const fsym = mockDeliv();
    fsym.entries.set(fsym.tgt, { ...fsym.entries.get(fsym.tgt)!, kind: "symlink" });
    await expect(listDeliv(fsym.options)).rejects.toMatchObject({ code: "execution_symlink_denied" });
    fsym.entries.set(fsym.tgt, { ...fsym.entries.get(fsym.tgt)!, kind: "file" });
    fsym.options.protectedPaths = ["/rem/ws"];
    await expect(listDeliv(fsym.options)).rejects.toMatchObject({ status: 403 });

    const fbig = mockDeliv();
    fbig.entries.set(fbig.tgt, { ...fbig.entries.get(fbig.tgt)!, size: MAX_DELIV + 1 });
    await expect(listDeliv(fbig.options)).rejects.toMatchObject({ status: 413 });
    await expect(readDeliv(fbig.options, "a".repeat(32))).rejects.toMatchObject({ status: 413 });

    for (const [mode, exp] of [["revoke", { status: 403 }], ["mtime", { status: 409, code: "task_deliverable_changed" }]] as const) {
      const fr = mockDeliv();
      const { files } = await listDeliv(fr.options);
      fr.read.mockImplementationOnce(async (o, l) => {
        if (mode === "revoke") fr.revoke();
        else fr.entries.get(fr.tgt)!.mtimeMs += 1;
        return ok(fr.bytes.subarray(o, o + l));
      });
      await expect(readDeliv(fr.options, files[0]!.id)).rejects.toMatchObject(exp);
      expect(fr.closes).toHaveBeenCalledTimes(1);
    }

    const fx = await createHubFixture({ http: true, enableLocalEnv: false });
    const id = "a".repeat(32);
    const bytes = Buffer.from("<!DOCTYPE html><script>window.parent.secret=1</script>");
    const file = { id, name: "页.html", mimeType: "text/html", size: bytes.length, url: `/api/tickets/T-1/deliverables/${id}`, previewable: true };
    const listSpy = vi.spyOn(fx.hub, "listTicketDeliverables").mockResolvedValue({ files: [file] });
    const readSpy = vi.spyOn(fx.hub, "readTicketDeliverable").mockResolvedValue({ file, bytes });

    eq((await fx.api!.get("/api/tickets/T-1/deliverables", { token: null })).status, 401);
    eq(listSpy.mock.calls.length, 0);
    eq((await fx.api!.get<{ files: unknown[] }>("/api/tickets/T-1/deliverables")).data.files, [file]);
    const dl = await fx.api!.get(file.url);
    eq(dl.status, 200);
    eq(readSpy.mock.calls[0]!.slice(0, 2), ["T-1", id]);
    eq(dl.text, bytes.toString());
    eq(readSpy.mock.calls[0]![2]!.abortSignal instanceof AbortSignal, true);
    eq(
      ["content-type", "content-security-policy", "x-content-type-options", "cache-control"].map((h) => dl.headers.get(h)),
      ["text/html", "default-src 'none'; sandbox", "nosniff", "no-store"],
    );
    expect(dl.headers.get("content-disposition")).toContain("attachment; filename*=UTF-8''");
    listSpy.mockRestore();
    readSpy.mockRestore();

    const tk: TicketRecord = {
      id: "T-1", commandId: "1", title: "r", goal: "r", scope: "r", role: "coder", status: "ready", envId: "rem",
      workspaceDir: "/rem/ws", workerConversationId: 900, runEpoch: 1, createdAt: 1, updatedAt: 1, latestReport: { state: "ready", summary: "text", at: 1 },
    };
    const edit = (fn: (s: any) => void) => fx.hub.harness.commit(async (tx) => fn(await tx.doc(KuloStateDoc)), ctx);
    await edit((s) => {
      s.tickets[tk.id] = tk;
    });
    const crEnv = vi.spyOn(fx.hub.envManager, "createWorkerExecutionEnv");
    eq(await fx.hub.listTicketDeliverables(tk.id), { files: [] });
    eq(crEnv.mock.calls.length, 0);

    await edit((s) => Object.assign(s.tickets[tk.id]!, { projectId: "p", grantRevision: 1, directoryId: "d", latestReport: { state: "ready", summary: "已保存 index.html", at: 2 } }));
    vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockReturnValue({ online: true } as never);
    vi.spyOn(fx.hub.projects, "get").mockResolvedValue({ id: "p", grantRevision: 2, workspaceDir: tk.workspaceDir, deviceId: tk.envId, directoryId: "d" } as never);
    const authSpy = vi.spyOn(fx.hub.projects, "ensureAuthorized");
    const denied = await fx.api!.get<{ code: string }>(`/api/tickets/${tk.id}/deliverables`);
    eq(denied.status, 403);
    eq(denied.data.code, "task_deliverable_scope_changed");
    eq(crEnv.mock.calls.length, 0);
    eq(authSpy.mock.calls.length, 0);

    const att = fx.hub.uploads.saveUpload({ name: "发.html", mimeType: "text/html", bytes: Buffer.from("<!doctype html>") });
    await edit((s) => {
      s.tickets[tk.id]!.latestReport!.attachments = [att];
    });
    expect((await fx.hub.listTicketDeliverables(tk.id)).files).toMatchObject([{ id: att.id, url: att.url, name: att.name, previewable: true }]);
    expect(crEnv).not.toHaveBeenCalled();
  });
});
