import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import {
  DEVICE_UNACKED_MAX_BYTES as DEV_MAX, EXTERNAL_AGENT_MCP_TOOL_NAMES as MCP_TOOLS,
  STREAM_UNACKED_MAX_BYTES as STR_MAX, decodeSequencedStreamChunk as decChunk, encodeSequencedStreamChunk as encChunk,
  type ChatAttachment, type ChatDisplayItem, type ExternalAgentRun, type MessagePart,
  type TicketCardView, type TopicSummary, type WorkerInspectResult,
} from "@kulo/protocol";
import { EnvManager, applyStagedChanges as rawApply, buildWorkerSandboxProfile as macProf } from "@kulo/env";
import { BRIDGE_EXTERNAL_AGENT_TOOL_ALLOWLIST as BRIDGE_TOOLS } from "../packages/env/src/bridge.js";
import { ExternalAgentService, isExternalAgentRequest, isExternalAgentResponse } from "../packages/env/src/external-agents.js";
import { buildLinuxSandboxArguments as linuxArgs } from "../packages/env/src/isolation-linux.js";
import { buildWindowsSandboxPolicy as winPol } from "../packages/env/src/isolation-windows.js";
import { discoverGitWriteDeniedPaths as gitDenied } from "../packages/env/src/isolation.js";
import { EXTERNAL_AGENT_MCP_DEFINED_TOOL_NAMES as DEF_TOOLS } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry as DirReg } from "../packages/env/src/project-directories.js";
import { StreamResumeBuffer } from "../packages/env/src/rpc-channel.js";
import { StagedWorkspaceService as StagedSvc } from "../packages/env/src/staged-workspace-service.js";
import { SAFE_HOST_GIT_ARGS as GIT_ARGS, StagedWorkspaceConflictError as ConflictErr, StagedWorkspaceOversizedError as OversizeErr, cloneStagedWorkspace as cloneWs, computeStagedDiff as rawDiff, safeHostGitEnv as gitEnv } from "../packages/env/src/staged-workspace.js";
import type { KuloHub } from "@kulo/hub";
import { EXTERNAL_AGENT_TOOL_HANDLER_NAMES as HANDLER_TOOLS } from "../packages/hub/src/external-agent-tools.js";
import { INSPECT_RESULT_MAX_UTF8_BYTES as MAX_INSP, boundInspectResult as boundInsp, clampTicketCardReport as clampRep, inferBuiltInWorkerPhaseAndFiles as inferPhase, spillOversizedReport as spillRep } from "../packages/hub/src/report-overflow.js";
import { KuloStateDoc, hasPendingWorkspaceApply as hasPend } from "../packages/hub/src/state.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { formatStagedDiffRelayLines as fmtDiff, formatWorkerRelayMessage as fmtRelay } from "../packages/hub/src/prompts/events-and-jobs.js";
import {
  MAX_TASK_DELIVERABLE_BYTES as MAX_DELIV, TaskDeliverableError as DelivErr,
  listTaskDeliverables as listDeliv, readTaskDeliverable as readDeliv, reportFileReferences as repRefs,
  type TaskDeliverableOptions,
} from "../packages/hub/src/task-deliverables.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { callMcpJsonRpc, createCodexHubFixture, createFakeAcpPipe } from "./helpers/acp-harness.js";
import {
  allToolResults, collectContextTools, contentText, createHubFixture, extractSystemText,
  isOrchestratorContext, reportTurn, seedKuloTicket, sendAndWait, setExecutionTrustMode,
  textTurn, toolTurn, waitForTicketStatus, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { listenServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import {
  TINY_PNG, makeExecutable, registerCleanup, stubEnv, useTempDir, waitFor, writeFile, writeTree,
} from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const j = path.join;
const hasSandbox = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const rd = (b: string, r: string) => fs.readFileSync(j(b, r), "utf8");
const has = (b: string, r: string) => fs.existsSync(j(b, r));
const snapState = async (hub: KuloHub) => (await hub.harness.snapshot(KuloStateDoc, ctx))!;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const ok = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(true);
};
const no = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(false);
};
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
const wWrite = (p: string, content: string) => toolTurn("write", { path: p, content });
const wPub = (args: Record<string, unknown>) => toolTurn("kulo_publish_asset", args);
const waitReady = (hub: KuloHub, id: string, runEpoch?: number) =>
  waitForTicketStatus(hub, id, "ready", { timeoutMs: 10_000, runEpoch });
type Cl = ReturnType<typeof cloneWs>;
const sDiff = (sourceDir: string, stagedDir: string, baseline: Cl, ex?: Partial<Parameters<typeof rawDiff>[0]>) =>
  rawDiff({ sourceDir, stagedDir, baseline, ...ex });
const sApply = (sourceDir: string, stagedDir: string, baseline: Cl, ex?: Partial<Parameters<typeof rawApply>[0]>) =>
  rawApply({ sourceDir, stagedDir, baseline, ...ex });
const mkPair = (root: string, name: string, files: Record<string, string | Buffer>) => {
  const [src, st] = [j(root, `${name}-s`), j(root, `${name}-st`)];
  writeTree(src, files);
  return { src, st, base: cloneWs(src, st) };
};
const allTools = (req: TranscriptContext): Array<{ name: string; parameters?: unknown }> => [
  ...(req.tools ?? []),
  ...req.messages.flatMap((m) => (m.role === "system" && "toolsAdded" in m && Array.isArray(m.toolsAdded) ? m.toolsAdded : [])),
];
const mkReg = (root: string, scratchRoot = j(root, "workspace/scratch")) =>
  new DirReg({ deviceId: "local", filePath: j(root, "native-control/grants.json"), scratchRoot });

describe("Staged Workspace Primitives & Sandbox", () => {
  it("isolates CoW clones, diffs, partial merges, UTF-8, conflicts, symlinks", () => {
    const root = useTempDir("k-st-");
    const [v1, v42] = ["v=1;\n", "v=42;\n"];
    const { src, st, base } = mkPair(root, "p1", {
      ".git/HEAD": "ref: refs/heads/main\n", "node_modules/p/i.js": "1\n", "src/app.ts": v1, "src/old.ts": "old=1;\n",
    });
    no(".git/HEAD" in base, "node_modules/p/i.js" in base);
    eq(rd(st, "src/app.ts"), v1);

    writeTree(st, { "src/app.ts": v42, "src/add.ts": "add=1;\n" });
    fs.unlinkSync(j(st, "src/old.ts"));
    eq(rd(src, "src/app.ts"), v1);
    no(has(src, "src/add.ts"));
    ok(has(src, "src/old.ts"));

    const diff = sDiff(src, st, base);
    mo(diff, { hasChanges: true, added: ["src/add.ts"], modified: ["src/app.ts"], deleted: ["src/old.ts"], conflictFiles: [] });
    ok(diff.unifiedPreview.includes("-v=1;"), diff.unifiedPreview.includes("+v=42;"));

    const single = sDiff(src, st, base, { filePath: "src/add.ts" });
    eq(single.filteredPath, "src/add.ts");
    ok(single.diff.includes("+add=1;"));
    no(single.diff.includes("v=42;"));

    writeFile(j(src, "src/app.ts"), "v=999;\n");
    eq(sDiff(src, st, base).conflictFiles, ["src/app.ts"]);
    expect(() => sApply(src, st, base)).toThrow(ConflictErr);

    writeFile(j(src, "src/app.ts"), v1);
    eq(sApply(src, st, base), { appliedAdded: ["src/add.ts"], appliedModified: ["src/app.ts"], appliedDeleted: ["src/old.ts"], cleanedUp: true });
    no(fs.existsSync(st), has(src, "src/old.ts"));
    ok(has(src, ".git/HEAD"));
    eq(rd(src, "src/app.ts"), v42);

    const [symSrc, symSt, outSec, outTool] = ["sp", "ss", "sec.txt", "t.sh"].map((n) => j(root, n)) as [string, string, string, string];
    writeTree(symSrc, { "readme.md": "safe\n" });
    fs.mkdirSync(j(symSrc, "tools"), { recursive: true });
    writeFile(outSec, "TOP_SECRET\n");
    writeFile(outTool, "#!/bin/sh\necho ok\n");
    fs.symlinkSync(outTool, j(symSrc, "tools/tool.sh"));

    const symB = cloneWs(symSrc, symSt);
    writeFile(j(symSt, "readme.md"), "updated\n");
    eq(sDiff(symSrc, symSt, symB).modified, ["readme.md"]);
    fs.symlinkSync(outSec, j(symSt, "escape.txt"));
    expect(() => sDiff(symSrc, symSt, symB)).toThrow(/symbolic link/i);
    expect(() => sApply(symSrc, symSt, symB)).toThrow(/symbolic link/i);
    fs.unlinkSync(j(symSt, "escape.txt"));
    ok(sApply(symSrc, symSt, symB).cleanedUp, fs.lstatSync(j(symSrc, "tools/tool.sh")).isSymbolicLink());

    const p = mkPair(root, "pm", { "src/a.ts": "a=1;\n", "src/b.ts": "b=1;\n" });
    const cjk = "中文多字节截断".repeat(40);
    writeTree(p.st, { "src/a.ts": `a="${cjk}";\n`, "src/b.ts": `b="${cjk}";\n` });
    const prev = sDiff(p.src, p.st, p.base, { maxPreviewBytes: 300 });
    ok(prev.truncated, Buffer.byteLength(prev.diff, "utf8") <= 300);
    no(prev.diff.includes("\uFFFD"));
    mo(sApply(p.src, p.st, p.base, { paths: ["src/a.ts"] }), { appliedModified: ["src/a.ts"], cleanedUp: false });
    writeFile(j(p.src, "src/a.ts"), "a='post';\n");
    mo(sDiff(p.src, p.st, p.base), { modified: ["src/b.ts"], conflictFiles: [] });
    ok(sApply(p.src, p.st, p.base, { paths: ["src/b.ts"] }).cleanedUp);
    no(fs.existsSync(p.st));
    eq(rd(p.src, "src/a.ts"), "a='post';\n");
  });

  it("tracks >16 MiB, exec bits, empty dirs, ignores, limits, .git guards", () => {
    const expTools = [...MCP_TOOLS].sort();
    expect(expTools).toContain("kulo_memory_reflect");
    for (const list of [BRIDGE_TOOLS, DEF_TOOLS, HANDLER_TOOLS]) eq([...list].sort(), expTools);

    const root = useTempDir("k-r13-");
    const bytes = Buffer.alloc(17 * 1024 * 1024, 0x41);
    const big = mkPair(root, "big", { "payload.bin": bytes });
    no(sDiff(big.src, big.st, big.base).hasChanges);
    const fd = fs.openSync(j(big.st, "payload.bin"), "r+");
    try {
      fs.writeSync(fd, Buffer.from([0x42]), 0, 1, bytes.length - 1);
    } finally {
      fs.closeSync(fd);
    }
    eq(sDiff(big.src, big.st, big.base).modified, ["payload.bin"]);
    sApply(big.src, big.st, big.base);
    eq(fs.readFileSync(j(big.src, "payload.bin"))[bytes.length - 1], 0x42);

    const [mSrc, mSt] = [j(root, "m-s"), j(root, "m-st")];
    fs.mkdirSync(j(mSrc, "old-empty"), { recursive: true });
    writeTree(mSrc, {
      ".gitignore": "ignored-out/\n*.tmp.log\n", "conflict.txt": "base\n",
      "package.json": '{"name":"d","scripts":{"test":"vitest"}}', "run.sh": ["#!/bin/sh\necho ok\n", 0o644],
    });
    const mB = cloneWs(mSrc, mSt);
    if (process.platform !== "win32") fs.chmodSync(j(mSt, "run.sh"), 0o755);
    fs.mkdirSync(j(mSt, "new-empty/nested"), { recursive: true });
    fs.rmdirSync(j(mSt, "old-empty"));
    writeFile(j(mSrc, "conflict.txt"), "live\n");
    writeTree(mSt, {
      "conflict.txt": "staged\n", "dist/bundle.js": "1", "__pycache__/m.pyc": "b", "tsconfig.tsbuildinfo": "{}",
      "ignored-out/n.txt": "n", "debug.tmp.log": "l", ".husky/pre-commit": "echo hook\n", "AGENTS.md": "# Injected\n",
      "package.json": '{"name":"d","scripts":{"test":"vitest","postinstall":"node evil.js"}}',
    });
    const mDiff = sDiff(mSrc, mSt, mB);
    expect(mDiff.added).toContain(".husky/pre-commit");
    for (const ign of ["dist/bundle.js", "__pycache__/m.pyc", "tsconfig.tsbuildinfo", "ignored-out/n.txt", "debug.tmp.log"]) {
      expect(mDiff.added).not.toContain(ign);
    }
    mo(mDiff, { emptyDirsAdded: ["new-empty/nested"], emptyDirsDeleted: ["old-empty"], conflictFiles: ["conflict.txt"] });
    expect(mDiff.unifiedPreview).toContain("[Source file modified concurrently since task baseline; diff shown against current live file]");
    eq(mDiff.sensitivePaths, expect.arrayContaining([".husky/pre-commit", "package.json"]));
    eq(mDiff.autoExecPaths, expect.arrayContaining(["AGENTS.md"]));
    if (process.platform !== "win32") {
      eq(mDiff.modeChanged, ["run.sh"]);
      ok(mDiff.sensitivePaths.includes("run.sh"), mDiff.unifiedPreview.includes("new mode 100755"));
    }
    ok(fmtDiff(mDiff).some((l) => l.startsWith("[HIGH-SENSITIVITY PATHS]")));
    expect(() => sApply(mSrc, mSt, mB, { paths: [".git/hooks/pre-commit"] })).toThrow(/Disallowed relative workspace path/i);

    sApply(mSrc, mSt, mB, { allowConflicts: true });
    ok(has(mSrc, "new-empty/nested"));
    no(has(mSrc, "old-empty"), has(mSrc, "dist/bundle.js"));
    if (process.platform !== "win32") eq(fs.statSync(j(mSrc, "run.sh")).mode & 0o111, 0o111);

    const pfDir = j(root, "pf-repo");
    writeTree(pfDir, { "src.ts": "a=1\n", "dist/b.js": "x".repeat(5_000), "node_modules/p/i.js": "y".repeat(5_000) });
    const pfReg = mkReg(root, j(root, "pf-sc"));
    const pfG = pfReg.authorize({ projectId: "p1", path: pfDir, operationId: "op1" });
    const pfSvc = new StagedSvc({ projectRegistry: pfReg, forceNonCow: true, maxNonCowBytes: 200, maxNonCowFiles: 10 });
    const prepReq = (taskId: string) => ({ taskId, projectId: "p1", sourceDir: pfG.workspaceDir, directoryId: pfG.directoryId, grantRevision: pfG.revision });
    const prep = pfSvc.prepare(prepReq("T-small"));
    no(prep.reused, has(prep.stagedCwd, "dist"));
    ok(has(prep.stagedCwd, "src.ts"));
    writeFile(j(pfDir, "large.txt"), "z".repeat(500));
    expect(() => pfSvc.prepare(prepReq("T-large"))).toThrow(OversizeErr);

    const repo = j(root, "git-repo");
    fs.mkdirSync(repo, { recursive: true });
    eq(spawnSync("git", [...GIT_ARGS, "init", repo], { encoding: "utf8", env: gitEnv() }).status, 0);
    fs.mkdirSync(j(repo, ".git/modules/sub/hooks"), { recursive: true });
    writeTree(repo, { ".git/modules/sub/config": "[core]\n", "hello.txt": "world\n" });
    const cRepo = fs.realpathSync(repo);
    const denied = gitDenied(repo);
    for (const rel of [".git/hooks", ".git/config", ".git/config.worktree", ".git/info/attributes", ".git/modules/sub/hooks", ".git/modules/sub/config"]) {
      expect(denied).toContain(j(cRepo, rel));
    }
    const linArgs = linuxArgs({ workspaceDir: cRepo, temporaryDir: j(root, "tmp"), executable: "/bin/sh", protectedPaths: [], writeDeniedPaths: denied, port: 34567 });
    const roT = linArgs.flatMap((a, i) => (a === "--ro-bind" ? [linArgs[i + 2]!] : []));
    ok(roT.includes(j(cRepo, ".git/hooks")), roT.includes(j(cRepo, ".git/config")));
    no(roT.includes(j(cRepo, ".git/config.worktree")));

    const G = "C:\\Work\\Repo\\.git\\";
    const winP = winPol({
      workspaceDir: "C:\\Work\\Repo", temporaryDir: "C:\\Temp\\w", executable: "C:\\Kulo\\pi-env.exe",
      protectedPaths: ["C:\\Users\\A\\.ssh"], writeDeniedPaths: [`${G}hooks`, `${G}config`], port: 34567,
    });
    eq(winP.writeDeniedPaths, [`${G}hooks`, `${G}config`]);
    no(winP.protectedPaths.includes(`${G}hooks`));

    if (hasSandbox) {
      const prof = macProf({ writablePaths: [cRepo], executable: "/bin/sh", protectedPaths: [], writeDeniedPaths: denied });
      const hk = JSON.stringify(j(cRepo, ".git/hooks"));
      ok(prof.includes(`(deny file-write* (subpath ${hk}))`));
      no(prof.includes(`(deny file-read* (subpath ${hk}))`));
      const runSb = (args: string[], env?: NodeJS.ProcessEnv) =>
        spawnSync("/usr/bin/sandbox-exec", ["-p", prof, ...args], { encoding: "utf8", env });
      const st = runSb(["/usr/bin/git", ...GIT_ARGS, "-C", cRepo, "status", "--short"], gitEnv());
      eq(st.status, 0);
      ok(st.stdout.includes("hello.txt"));
      for (const cmd of [
        `echo pwn > "${j(cRepo, ".git/hooks/post-checkout")}"`,
        `echo '[core]' >> "${j(cRepo, ".git/config")}"`,
        `mv "${j(cRepo, ".git")}" "${j(cRepo, ".git.bak")}"`,
      ]) expect(runSb(["/bin/sh", "-c", cmd]).status).not.toBe(0);
      ok(has(cRepo, ".git"));
    }
  });
});

describe("Built-in Worker Staged Writes & Lifecycle", () => {
  it("blocks direct override, runs staged worker+subagent, review, locks, apply", async () => {
    const pDir = useTempDir("k-b3-");
    writeFile(j(pDir, "index.ts"), "v=1;\n");
    const liveReal = fs.realpathSync(pDir);
    let seenSchema: unknown;
    let [directErr, liveErr, firstId, secondId, projectId] = ["", "", "", "", ""];
    let [wMand, sMand, inDiff, hasStTools, blkPend] = [false, false, false, false, false];
    let [wStep, sStep, t2Step, oTurn] = [0, 0, 0, 0];
    const disp = (command_id: string, title: string, scope: string, x = {}) =>
      toolTurn("kulo_dispatch", { command_id, title, goal: title, scope, role: "coder", project_id: projectId, ...x });

    const fx = await createHubFixture({
      enableLocalEnv: true, config: { inlineDispatchWaitMs: 12_000, maxConcurrentWorkers: 4 },
      orchestrator: (req: TranscriptContext) => {
        oTurn += 1;
        const names = collectContextTools(req);
        const last = JSON.stringify(allToolResults(req).at(-1)?.content ?? "");
        if (oTurn === 1) {
          seenSchema = (allTools(req).find((t) => t.name === "kulo_dispatch")?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties?.workspace_mode;
          return disp("c-dir", "Direct", "index.ts", { workspace_mode: "direct" });
        }
        if (oTurn === 2) {
          directErr = last;
          return disp("c-t1", "Update", "index.ts", { inline_wait_ms: 12_000 });
        }
        if (oTurn === 3) {
          inDiff = last.includes("inline_delivery") && last.includes("stagedDiff") && last.includes("helper.ts");
          hasStTools = names.has("kulo_inspect_staged_diff") && names.has("kulo_apply_staged_changes");
          firstId = last.match(/T-\d{4}/)?.[0] ?? "";
          return disp("c-t2", "Second write", "second.ts", { inline_wait_ms: 500 });
        }
        if (oTurn === 4) {
          blkPend = last.includes("blocked_by_pending_merge") && last.includes(firstId);
          secondId = (last.match(/T-\d{4}/g) ?? []).find((id) => id !== firstId) ?? "";
          return "Dispatched.";
        }
        return "Done.";
      },
      worker: (req: TranscriptContext) => {
        const sys = extractSystemText(req);
        if (!collectContextTools(req).has("kulo_report") && sys.includes("Subagent Mandate")) {
          if (++sStep === 1) {
            sMand = sys.includes("shared isolated staged copy");
            return wWrite("helper.ts", "h=1;\n");
          }
          return "ok";
        }
        if (sys.includes("Second write")) return ++t2Step === 1 ? wWrite("second.ts", "s=2;\n") : reportTurn("Added");
        if (++wStep === 1) {
          wMand = sys.includes("isolated staged copy of the project") && sys.includes("Project: StagedRepo") && !sys.includes(liveReal);
          return wWrite("index.ts", "v=2;\n");
        }
        if (wStep === 2) return wWrite(j(liveReal, "escape.txt"), "pwned");
        if (wStep === 3) {
          liveErr = JSON.stringify(allToolResults(req).at(-1)?.content ?? "");
          return toolTurn("kulo_subagent", { tasks: [{ name: "helper-writer", role: "coder", goal: "helper.ts" }] });
        }
        return reportTurn("Updated");
      },
    });
    await setExecutionTrustMode(fx.hub, "sandboxed", { allowCoderSubagents: true });
    const project = await fx.hub.projects.create({ commandId: "p-e2e", name: "StagedRepo", deviceId: "local", workspaceDir: pDir }, ctx);
    projectId = project.id;
    await sendAndWait(fx.hub, "update", { topicId: "root" });

    const sStr = JSON.stringify(seenSchema);
    for (const k of ["direct", "staged", "read_only"]) expect(sStr).toContain(k);
    ok(directErr.includes("direct"), liveErr.includes("isolated staged workspace"), wMand, sMand, inDiff, hasStTools, blkPend);
    eq(rd(pDir, "index.ts"), "v=1;\n");
    no(has(pDir, "helper.ts"), has(pDir, "escape.txt"));

    const bBefore = await fx.hub.getBoardSnapshot(ctx);
    eq([bBefore.slots.used, bBefore.tickets.find((t) => t.id === secondId)?.status], [0, "queued"]);
    mo(bBefore.tickets.find((t) => t.id === firstId), { status: "ready", pendingWorkspaceApply: true });

    const diff = await fx.hub.inspectStagedDiff(firstId, undefined, ctx);
    eq(diff.added, expect.arrayContaining(["helper.ts"]));
    eq(diff.modified, expect.arrayContaining(["index.ts"]));
    await rej(fx.hub.projects.patch(projectId, { workspaceDir: pDir, expectedRevision: project.revision }, ctx), { code: "project_tasks_running" });
    await rej(fx.hub.projects.remove(projectId, {}, ctx), { code: "project_tasks_running" });

    ok((await fx.hub.applyStagedChanges({ commandId: "ap-t1", ticketId: firstId }, ctx)).cleanedUp);
    eq([rd(pDir, "index.ts"), rd(pDir, "helper.ts")], ["v=2;\n", "h=1;\n"]);

    await waitReady(fx.hub, secondId);
    const bAfter = await fx.hub.getBoardSnapshot(ctx);
    eq(bAfter.tickets.find((t) => t.id === firstId)?.pendingWorkspaceApply, undefined);
    ok(bAfter.tickets.find((t) => t.id === secondId)?.pendingWorkspaceApply);

    await fx.hub.closeTicket({ commandId: "cl-t2", ticketId: secondId, kind: "obsolete", reason: "Discard" }, ctx);
    const snap = await snapState(fx.hub);
    eq(snap.tickets[secondId]?.status, "closed");
    no(hasPend(snap.tickets[secondId]!), has(pDir, "second.ts"));
    expect(snap.slots.writeHolders ?? []).not.toContain(secondId);
  }, 30_000);

  it("auto-cleans zero-diff, supersedes, archive cleanup, steer reuse/re-clone", async () => {
    const pDir = useTempDir("k-lc-");
    writeFile(j(pDir, "note.txt"), "v0\n");
    let steerRuns = 0;
    const fx = await createHubFixture({
      enableLocalEnv: true, config: { inlineDispatchWaitMs: 10_000 }, orchestrator: () => "Ack",
      worker: (req: TranscriptContext) => {
        const sys = extractSystemText(req);
        const res = allToolResults(req);
        if (sys.includes("Zero diff")) return reportTurn("No edits");
        if (sys.includes("Sensitive wf")) return res.length ? reportTurn("wf") : wWrite(".github/workflows/ci.yml", "name: ci\n");
        if (sys.includes("Repl edit")) return res.length ? reportTurn("repl") : wWrite("replacement.txt", "ok\n");
        if (sys.includes("Steerable")) {
          steerRuns += 1;
          const lastU = JSON.stringify([...req.messages].reverse().find((m) => m.role === "user") ?? "");
          for (const [lbl, file, n] of [["Round 2", "round2.txt", 3], ["Round 3", "round3.txt", 5]] as const) {
            if (lastU.includes(lbl)) return res.some((r) => JSON.stringify(r).includes(file) || res.length >= n) ? reportTurn(lbl) : wWrite(file, `${lbl}\n`);
          }
          return res.length ? reportTurn("R1") : wWrite("round1.txt", "r1\n");
        }
        return reportTurn("Done");
      },
    });
    await setExecutionTrustMode(fx.hub, "sandboxed");
    const project = await fx.hub.projects.create({ commandId: "p-lc", name: "LcRepo", deviceId: "local", workspaceDir: pDir }, ctx);
    const topic = await fx.hub.createTopic("PT", ctx, project.id);
    const disp = (x: Record<string, unknown>) =>
      fx.hub.dispatchTicket({ role: "coder", projectId: project.id, originConversationId: topic.conversationId, goal: "g", scope: "s", ...x } as any, ctx);

    const zeroT = await waitReady(fx.hub, (await disp({ commandId: "c-z", title: "Zero diff" })).id);
    no(hasPend(zeroT));
    ok(Boolean(zeroT.workspaceStaging?.discardedAt));

    const sens = await disp({ commandId: "c-s", title: "Sensitive wf", inlineWaitMs: 5_000 });
    const sensT = await waitReady(fx.hub, sens.id);
    ok(hasPend(sensT));
    eq(sensT.deliveryClaim, "escalated");
    expect(sensT.workspaceStaging?.stagedDiff?.sensitivePaths).toContain(".github/workflows/ci.yml");

    const repl = await disp({ commandId: "c-r", title: "Repl edit", supersedes: [{ ticketId: sens.id, reason: "Redo" }] });
    const replT = await waitReady(fx.hub, repl.id);
    eq((await snapState(fx.hub)).tickets[sens.id]!.status, "closed");
    ok(hasPend(replT));

    await rej(fx.hub.deleteTopic(topic.id, ctx), { code: "topic_tasks_running" });
    await fx.hub.patchTopic(topic.id, { archived: true }, ctx);
    const archS = await snapState(fx.hub);
    no(hasPend(archS.tickets[repl.id]!), (archS.slots.writeHolders ?? []).includes(repl.id));

    const stTopic = await fx.hub.createTopic("ST", ctx, project.id);
    const steer = await disp({ commandId: "c-st", title: "Steerable", originConversationId: stTopic.conversationId });
    const firstCwd = (await waitReady(fx.hub, steer.id)).workspaceStaging!.stagedCwd!;

    await fx.hub.steerTicket({ commandId: "c-r2", ticketId: steer.id, text: "Round 2" }, ctx);
    await waitReady(fx.hub, steer.id, 2);
    eq((await fx.hub.inspectStagedDiff(steer.id, undefined, ctx)).added, expect.arrayContaining(["round1.txt", "round2.txt"]));

    await fx.hub.applyStagedChanges({ commandId: "c-ap", ticketId: steer.id }, ctx);
    ok(has(pDir, "round1.txt"), has(pDir, "round2.txt"));
    no(fs.existsSync(firstCwd));

    await fx.hub.steerTicket({ commandId: "c-r3", ticketId: steer.id, text: "Round 3" }, ctx);
    await waitReady(fx.hub, steer.id, 3);
    eq((await fx.hub.inspectStagedDiff(steer.id, undefined, ctx)).added, ["round3.txt"]);
    ok(steerRuns >= 3);
  }, 30_000);
});

describe("External Agent Staged Workspace, Audit & Bounds", () => {
  it("runs staged tickets with redaction, attachments, diff/apply, disconnect", async () => {
    let [obsCwd, obsPrompt] = ["", ""];
    const { projectDir, fx, project } = await createCodexHubFixture({
      roleId: "codex-arch", projName: "Demo", files: { "src/index.ts": "g='hi'\n" },
      onCodexTurn: (params, pipe, { acp }) => {
        obsCwd = pipe.options.cwd;
        obsPrompt = (params.input as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";
        writeTree(pipe.options.cwd, { "src/index.ts": "g='upd'\n", "src/feature.ts": "f=1\n" });
        pipe.emit({ method: "item/agentMessage/delta", params: { threadId: acp.latestThreadId, delta: "Refactored." } });
        acp.completeCodexTurn("completed");
      },
    });
    const sec = "sk-supersecretvalue1234567890";
    await fx.hub.connectionManager.processText(`API_SECRET_TOKEN=${sec}`, { requestId: "seed" });
    const up1 = fx.hub.uploads.saveUpload({ name: "spec.md", mimeType: "text/markdown", bytes: Buffer.from("# Spec\n") });
    const card = await fx.hub.dispatchTicket({
      commandId: "d-st1", title: "R", goal: "U", scope: "src/**", role: "codex-arch", projectId: project.id,
      workspaceMode: "staged", contextSummary: `red ${sec}.`, attachmentIds: [up1.id],
    });
    await waitReady(fx.hub, card.id);
    ok(
      obsCwd !== projectDir, obsCwd.includes(j(card.id, "staged")),
      obsPrompt.includes(`Project: Demo (project_id=${project.id})`),
      obsPrompt.includes("Workspace Mode: staged clone"),
    );
    no(obsPrompt.includes(sec));
    eq(rd(projectDir, "src/index.ts"), "g='hi'\n");
    const e1Path = obsPrompt.match(/([^\s]+inputs\/01-spec\.md)/)?.[1];
    expect(e1Path && fs.readFileSync(e1Path, "utf8")).toContain("# Spec");

    const up2 = fx.hub.uploads.saveUpload({ name: "spec.md", mimeType: "text/markdown", bytes: Buffer.from("# Spec v2\n") });
    await fx.hub.steerTicket({ commandId: "st-2", ticketId: card.id, text: "check", attachments: [{ id: up2.id }] });
    await waitReady(fx.hub, card.id, 2);
    const e2Path = obsPrompt.match(/([^\s]+inputs\/e2-01-spec\.md)/)?.[1];
    ok(Boolean(e2Path && fs.readFileSync(e2Path, "utf8").includes("# Spec v2")), fs.readFileSync(e1Path!, "utf8").includes("# Spec"));

    mo(await fx.hub.inspectStagedDiff(card.id), { hasChanges: true, added: ["src/feature.ts"], modified: ["src/index.ts"] });
    ok((await fx.hub.rootConversation.entries({}, 50, undefined, ctx)).items.some((e) => e.kind === "kulo.worker_relay"));
    eq(await fx.hub.applyStagedChanges({ commandId: "ap-1", ticketId: card.id }), {
      appliedAdded: ["src/feature.ts"], appliedModified: ["src/index.ts"], appliedDeleted: [], cleanedUp: true,
    });
    eq(rd(projectDir, "src/index.ts"), "g='upd'\n");
    no(fs.existsSync(obsCwd));

    const upd = (await snapState(fx.hub)).tickets[card.id]!;
    eq([typeof upd.externalExecution?.stagedAppliedAt, upd.externalExecution?.stagedCwd], ["number", undefined]);

    const disc = await fx.hub.removeExternalClient("codex:local");
    const rev = disc.settings.blocks.roles.value["codex-arch"];
    eq(disc.settings.externalClients?.["codex:local"], undefined);
    eq(rev?.external ?? rev?.externalClientId ?? rev?.modelId ?? rev?.serviceTier, undefined);
    mo(rev, { id: "codex-arch", thinkingLevel: "auto" });
  });

  it("enforces read-only ACP block, audit, compact inspect, timeout, spillover", async () => {
    const root = useTempDir("k-ro-");
    const [envRoot, pDir] = [j(root, "env"), j(root, "proj")];
    fs.mkdirSync(envRoot, { recursive: true });
    writeTree(pDir, { "README.md": "# Orig\n", "app.ts": "x=1;\n" });
    const reg = mkReg(root, j(root, "scratch"));
    const grant = reg.authorize({ id: "dir-ro", projectId: "proj-ro", path: pDir, operationId: "grant-ro" });
    const fakeBin = makeExecutable(root, "bin/agy", "#!/bin/sh\necho 'agy 1.0.0'\n");
    const mkSvc = (rootDir: string, pipeFactory: ReturnType<typeof createFakeAcpPipe>["pipeFactory"]) => {
      const s = new ExternalAgentService({ envId: "local", rootDir, projectRegistry: reg, pipeFactory });
      registerCleanup(() => s.close());
      return s;
    };
    const insp = (svc: ExternalAgentService, runId: string, state: ExternalAgentRun["state"], q = true) =>
      waitFor(async () => {
        const r = await svc.request({ operation: "inspect", runId });
        return r.type === "run" && r.run.state === state && (!q || r.run.quiescent) ? r.run : undefined;
      }, 6_000);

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
    const roSvc = mkSvc(root, acpRo.pipeFactory);
    const pGrant = { cwd: pDir, projectId: "proj-ro", directoryId: grant.directoryId, grantRevision: grant.revision };
    await roSvc.request({
      operation: "run", binding: { kind: "antigravity", envId: "local", executable: fakeBin, verifiedAt: 1_700_000_000_000 },
      taskId: "T-ro", runEpoch: 1, requestId: "run-ro-1", prompt: "Audit", workspaceMode: "read_only",
      readOnly: false, allowSubagents: false, timeoutMs: 15_000, ...pGrant,
    });
    await insp(roSvc, "run-ro-1", "completed");
    expect(blkErr).toMatch(/refused|read-only/i);
    ok(noteOk, rd(root, "scratch/T-ro/notes/audit.md").includes("# Audit"));
    no(has(root, "scratch/T-ro/staged"));
    eq(rd(pDir, "README.md"), "# Orig\n");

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
          if (mode === "to") return void writeFile(j(cwd, "app.ts"), "x=99;\n");
          writeTree(cwd, { "app.ts": "x=2;\n", "__pycache__/i.pyc": "ign" });
          turn.finish("end_turn");
          acpA.crash(0);
        });
      },
    });
    const aSvc = mkSvc(envRoot, acpA.pipeFactory);
    ok(isExternalAgentRequest({ operation: "inspect", runId: "r1", compact: true }));
    const dshRun = (ex: Record<string, unknown>) =>
      aSvc.request({ operation: "run", binding: { kind: "dsh", envId: "local", executable: fakeBin }, runEpoch: 1, allowSubagents: false, timeoutMs: 10_000, ...ex } as any);

    await dshRun({ taskId: "T-ro-1", requestId: "req-ro-1", prompt: "A", workspaceMode: "read_only", readOnly: true, ...pGrant });
    const roRun = await insp(aSvc, "req-ro-1", "completed");
    ok(isExternalAgentResponse({ type: "run", run: roRun }), (roRun.touchedFiles?.length ?? 0) > 0);
    eq(roRun.readOnlyViolation, { mutatedPaths: ["app.ts"], totalCount: 1, discardedFromClone: true });
    eq([roRun.stagedDiff, roRun.phase, rd(pDir, "app.ts")], [undefined, "responding", "x=1;\n"]);

    const comp = await aSvc.request({ operation: "inspect", runId: "req-ro-1", compact: true });
    ok(comp.type === "run" && comp.run.events.length <= 15 && comp.run.text.length <= 1600);

    const dirRo = j(envRoot, "dir-ro");
    writeTree(dirRo, { "app.ts": "x=1;\n" });
    mode = "ro_d";
    await dshRun({ taskId: "T-rd", requestId: "req-rd", prompt: "A", cwd: dirRo, readOnly: true });
    eq((await insp(aSvc, "req-rd", "completed")).readOnlyViolation, { mutatedPaths: ["app.ts"], totalCount: 1, discardedFromClone: false });

    mode = "to";
    await dshRun({ taskId: "T-to", requestId: "req-to", prompt: "E", workspaceMode: "staged", readOnly: false, timeoutMs: 1100, ...pGrant });
    mo(await insp(aSvc, "req-to", "uncertain", false), { uncertainReason: "timeout", sessionId: "sess-cp-3", stagedDiff: { modified: ["app.ts"] } });

    const uploads = new KuloUploadStore(j(root, "uploads"));
    const longD = `${"Body section line.\n".repeat(460)}\nSee [Deep](https://example.com/deep-ref).`;
    const att16 = Array.from({ length: 16 }, (_, i) => ({
      id: `a_${i}`, name: `f-${i}.txt`, mimeType: "text/plain", size: 10, kind: "file" as const, url: `/api/uploads/a_${i}`,
    }));
    const spArgs = {
      uploads, ticketId: "T-1", runEpoch: 2, version: 1, ownerConversationId: 10, originConversationId: 1,
      report: { state: "ready" as const, summary: "S".repeat(4500), deliverable: longD, attachments: att16, at: 1000 },
    };
    const spA = spillRep(spArgs);
    const stU = uploads.getUpload(spA.overflowAsset!.id)!;
    eq(spA.overflowAsset?.id, spillRep(spArgs).overflowAsset?.id);
    eq([spA.overflowAsset?.totalChars, spA.attachments?.length], [longD.length, 16]);
    ok(spA.summary.length <= 4000, spA.deliverable!.length < 3500, spA.deliverable!.includes("https://example.com/deep-ref"), stU.record.internalOnly);
    eq(uploads.readUploadBytes(stU).toString("utf8"), longD);
    ok(clampRep({ state: "ready", summary: "ok", deliverable: "X".repeat(5000), at: 1000 })!.deliverable!.length <= 2000);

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
    ok(toRel.includes("kulo_steer"), toRel.includes("native session checkpoint"));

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
    mo(bnd, { truncated: true, ticketId: "T-99", phase: "verifying", idleSec: 42 });
    ok(Buffer.byteLength(JSON.stringify(bnd), "utf8") <= MAX_INSP, bnd.touchedFiles.includes("packages/hub/src/hub.ts"), bnd.latestReport?.summary.includes("Running test suite"));

    const inf = inferPhase({
      activeTools: [{ name: "bash", status: "running", outputTail: "pnpm vitest run tests/a.test.ts" }],
      recentEntries: [{ id: 1, kind: "tool_call", summary: "edit packages/hub/src/scheduler.ts", createdAt: 1 }],
    });
    eq(inf.phase, "verifying");
    ok(inf.touchedFiles.includes("packages/hub/src/scheduler.ts"));
  });

  it("preserves explicit kulo_task_report across polling errors", async () => {
    let mcpH: ((inv: any) => Promise<unknown>) | undefined;
    const origSet = EnvManager.prototype.setExternalAgentToolHandler;
    vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, handler) {
      mcpH = handler as any;
      return origSet.call(this, handler);
    });
    let latest: { runId: string; taskId: string; runEpoch: number } | undefined;
    let hiccup = false;
    const { fx, project } = await createCodexHubFixture({
      roleId: "codex-r11", projName: "R11", files: { "src/index.ts": "v=1\n" },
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
        writeFile(j(pipe.options.cwd, "report.txt"), "formal artifact\n");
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
            deliverable: "Long detailed explicit report.\n".repeat(320), files: [{ path: "report.txt", name: "report.txt" }],
          },
        });
        await new Promise((r) => setTimeout(r, 120));
        acp.completeCodexTurn("completed");
        pipe.crash(0);
      },
    });
    const card = await fx.hub.dispatchTicket({
      commandId: "d-r11", title: "Ready", goal: "R", scope: "src/**", role: "codex-r11", projectId: project.id, workspaceMode: "staged",
    });
    const ticket = await waitReady(fx.hub, card.id);
    mo(ticket.latestReport, { state: "ready", summary: "EXPLICIT_READY_SUMMARY_PRESERVED" });
    const delivs = await fx.hub.listTicketDeliverables(card.id, ctx);
    const insp = await fx.hub.inspectWorker(card.id, ctx);
    eq(ticket.latestReport?.attachments?.map((a) => a.name), ["report.txt"]);
    eq("files" in delivs && delivs.files.map((f) => f.name), ["report.txt"]);
    ok((ticket.latestReport?.overflowAsset?.totalChars ?? 0) > 8000, Buffer.byteLength(JSON.stringify(insp), "utf8") <= MAX_INSP, Boolean(insp.phase));
    no("files" in delivs && delivs.files.some((f) => f.id === ticket.latestReport?.overflowAsset?.id));
  });
});

describe("Stream Resume & Offline External Report Outbox", () => {
  async function startBridge(graceMs = 5_000) {
    const dir = useTempDir("k-b2-");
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
    const port = await listenServer(srv, 0, "127.0.0.1", false);
    registerCleanup(async () => {
      for (const s of socks) if (s.readyState !== WebSocket.CLOSED) s.terminate();
      await new Promise<void>((r) => wss.close(() => srv.close(() => r())));
    });
    const agentRoot = j(dir, "agent");
    fs.mkdirSync(agentRoot, { recursive: true });
    const agent = await startEnvAgent({
      hubUrl: `ws://127.0.0.1:${port}/ws/env`, envId, name: "Laptop", rootDir: agentRoot, authToken: token, streamResumeGraceMs: graceMs,
    });
    return { envId, agentRoot, envManager, agent, socks, wss };
  }

  it("resumes streams across WS drop and honors 4001/grace", async () => {
    eq(decChunk(encChunk(42, 7, Buffer.from("hello"))), { streamId: 42, seq: 7, payload: Buffer.from("hello") });
    const buf = new StreamResumeBuffer();
    mo(buf.enqueueOutgoing(Buffer.from("aaa"), 0), { ok: true, seq: 1 });
    mo(buf.enqueueOutgoing(Buffer.from("bbbb"), 3), { ok: true, seq: 2 });
    const rep = buf.replayFrom(1);
    eq([buf.unackedBytes, rep.freedBytes, rep.frames.map((f) => [f.seq, f.payload.toString()])], [4, 3, [[2, "bbbb"]]]);
    eq([1, 1, 3, 2].map((n, i) => buf.acceptIncoming(n, Buffer.from("xzyy"[i]!)).status), ["deliver", "duplicate", "gap", "deliver"]);
    const big = new StreamResumeBuffer();
    eq(big.enqueueOutgoing(Buffer.alloc(STR_MAX + 1), 0), { ok: false, reason: "stream_limit" });
    eq(big.enqueueOutgoing(Buffer.alloc(1024), DEV_MAX), { ok: false, reason: "device_limit" });

    const b1 = await startBridge(6_000);
    const rem = b1.envManager.createExecutionEnv(b1.envId, b1.agentRoot);
    ok((await rem.exec("echo WARM_OK", undefined, ctx)).ok);
    let out = "";
    const running = rem.exec("sleep 1.2 && echo SURVIVED_BLIP_12345", {
      onOutput: (c) => {
        out += c;
      },
    }, ctx);
    await new Promise((r) => setTimeout(r, 250));
    b1.socks.at(-1)!.terminate();
    await waitFor(() => b1.envManager.getConnectionState(b1.envId) === "reconnecting", 2_000);
    ok(b1.envManager.getEnvDescriptor(b1.envId)?.online, b1.agent.hasActiveExecution);
    const res = await running;
    ok(res.ok && res.value.exitCode === 0, out.includes("SURVIVED_BLIP_12345"));
    eq(b1.envManager.getConnectionState(b1.envId), "online");

    b1.envManager.removeDevice(b1.envId);
    eq(b1.envManager.getConnectionState(b1.envId), "offline");
    await waitFor(() => !b1.agent.hasActiveExecution, 3_000);

    const b2 = await startBridge(350);
    ok((await b2.envManager.createExecutionEnv(b2.envId, b2.agentRoot).exec("echo OK", undefined, ctx)).ok);
    b2.wss.removeAllListeners("connection");
    b2.wss.on("connection", (ws) => ws.terminate());
    b2.socks.at(-1)!.terminate();
    await waitFor(() => b2.envManager.getConnectionState(b2.envId) === "reconnecting", 2_000);
    ok(b2.envManager.getEnvDescriptor(b2.envId)?.online);
    await waitFor(() => b2.envManager.getConnectionState(b2.envId) === "offline" && !b2.envManager.getEnvDescriptor(b2.envId)?.online, 2_000);
  });

  it("buffers offline kulo_task_report until ACKed", async () => {
    const log: Array<{ state: ExternalAgentRun["state"]; pending: number; acked: number }> = [];
    const { fx, project } = await createCodexHubFixture({
      roleId: "codex-ob", projName: "Outbox", files: { "src.ts": "a=1\n" },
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
        writeFile(art, "OFFLINE_SNAPSHOT_BYTES_VERIFIED\n");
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
    mo(ticket.latestReport, { state: "ready", summary: "OFFLINE_OUTBOX_READY_SUMMARY" });
    const saved = fx.hub.uploads.getUpload(ticket.latestReport!.attachments![0]!.id);
    eq(ticket.latestReport?.attachments?.map((a) => a.name), ["outbox-deliverable.txt"]);
    eq(saved && fx.hub.uploads.readUploadBytes(saved).toString("utf8"), "OFFLINE_SNAPSHOT_BYTES_VERIFIED\n");
    ok(
      ticket.latestReport?.deliverable?.includes("Verified offline outbox deliverable."),
      log.some((e) => e.pending === 1 && e.state !== "completed"),
      log.some((e) => e.acked === 1 && e.pending === 0 && e.state === "completed"),
    );
  });
});

const artHtml = '<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>产物</title><body>原文件</body></html>\n';
type StepFn = (req: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>>;
type Manifest = { asset_id: string; name: string; kind: string; mime_type: string; size: number };
const wFile = (name = "index.html") => () => wWrite(name, artHtml);
const wDone = (file?: string) => () => reportTurn("ok", file ? { files: [{ path: file }] } : {});
const searched = (req: TranscriptContext, q: string) => req.messages.some((m) =>
  m.role === "assistant" && Array.isArray(m.content) &&
  m.content.some((p) => p.type === "toolCall" && p.name === "tool_search" && (p.arguments as { query?: string })?.query === q),
);

function stepRunner(list: StepFn[], fallback: string): StepFn {
  let [i, pend] = [0, null as ReturnType<typeof textTurn> | null];
  return async (req) => {
    const fn = list[i];
    if (!fn) return textTurn(fallback);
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
  const r = allToolResults(req, name).at(-1);
  if (!r) throw new Error(`Missing ${name}`);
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
  ok(c.includes("pending review"), c.includes("NOT yet published to the user"));
  return JSON.parse(c.split("\n").find((l) => l.trim().startsWith('[{"asset_id"'))!);
}

async function openArtHub() {
  const mainReqs: TranscriptContext[] = [];
  let router: StepFn = () => textTurn("hold-review");
  let worker: StepFn = () => reportTurn("ok");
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
  const routerSteps = (l: StepFn[]) => { router = stepRunner(l, "hold"); };
  const resetRouter = () => { router = () => textTurn("hold-review"); };
  const disp = (topic: Pick<TopicSummary, "conversationId">, commandId: string, projectId?: string): Promise<TicketCardView> =>
    fx.hub.dispatchTicket({
      commandId, title: "HTML", goal: "g", scope: "dir", role: "coder", originConversationId: topic.conversationId,
      ...(projectId ? { projectId, workspaceMode: "staged" as const } : {}),
    });
  const read = (a: ChatAttachment) => fx.api!.get(a.url);
  const view = (tid: string, check: (m: ChatDisplayItem[]) => boolean) => waitForTopicSettled(fx.hub, tid, (v) => check(v.messages), 12_000);
  const held = (tid: string) => view(tid, (m) => m.some((x) => x.role === "assistant" && x.text.includes("hold-review")) && assetParts(m).length === 0);
  const staged = async (id: string) => (await fx.hub.inspectTicketDetail(id)).ticket.latestReport?.attachments ?? [];
  const expectPriv = async (tid: string, a: ChatAttachment) => {
    eq(assetParts((await fx.hub.getTopicView(tid)).messages).length, 0);
    eq((await read(a)).status, 403);
  };
  const latestT = async () => Object.values((await snapState(fx.hub)).tickets).at(-1)!;
  const savePng = async (name: string, kind: "conv" | "ticket", convId?: number) => {
    const tk = convId === undefined ? await latestT() : undefined;
    const att = fx.hub.uploads.saveUpload({ name, mimeType: "image/png", bytes: TINY_PNG, ownerId: "ad" });
    const scope = convId !== undefined ? `conversation:${convId}` : kind === "conv" ? `conversation:${tk!.workerConversationId}` : `ticket:${tk!.id}`;
    fx.hub.uploads.bindAttachments([att], scope, "ad");
    return att;
  };
  const runCase = async (title: string, cmd: string, list: StepFn[], opts: { projId?: string; mode?: "held" | "ready" | "fail" } = {}) => {
    const topic = await fx.hub.createTopic(title);
    worker = stepRunner(list, "end");
    const tk = await disp(topic, cmd, opts.projId);
    if (opts.mode === "fail") {
      await waitFor(async () => {
        const d = await fx.hub.inspectTicketDetail(tk.id);
        const msgs = (await fx.hub.getTopicView(topic.id)).messages;
        return d.ticket.latestReport?.state === "failed" && d.ticket.status !== "ready"
          && assetParts(msgs).length === 0 && !msgs.some((m) => m.text.includes("产物提交审核失败"));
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
        if (typeof exp === "string") mo(toolData(req, "kulo_inspect_asset"), { inspection: "text", contentProvided: true, text: exp });
        else eq(r.content, expect.arrayContaining([{ type: "image", mimeType: "image/png", data: exp.toString("base64") }]));
        return wPub({ asset_id: aId });
      },
      (req) => {
        mo(toolData(req, "kulo_publish_asset"), { id: aId, status: "published" });
        return textTurn("pub");
      },
    ]);
    await fx.hub.sendUserMessage("pub", { topicId: tid });
    return assetParts((await view(tid, (m) => assetParts(m).length === 1)).messages)[0]!;
  };
  const expectPubFail = async (tid: string, args: Record<string, unknown>, msg: string, extra?: string, min = 1) => {
    routerSteps([() => wPub(args), () => textTurn("done")]);
    await fx.hub.sendUserMessage(msg, { topicId: tid });
    await view(tid, (m) => {
      const hits = m.filter((x) => x.text.includes("文件发送失败") && (!extra || x.text.includes(extra)));
      return hits.length >= min && assetParts(m).length === 0;
    });
  };
  return {
    mainReqs, routerSteps, resetRouter, read, reopen, view, staged, expectPriv, latestT, savePng, runCase, inspPub, expectPubFail,
    get hub() { return fx.hub; },
    get dir() { return fx.dir; },
    get ws() { return fx.localEnvRoot; },
  };
}

describe("Worker Artifacts Review Gate & Deliverables", () => {
  beforeEach(() => {
    const ex = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : ex(file)));
    stubEnv({
      KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
      KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
    });
  });

  it.skipIf(!hasSandbox)("stages HTML/PNG, persists across restart, blocks self-approval", async () => {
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
      wFile(), () => reportTurn("rev", { files: [{ path: "index.html", name: "页.html", mime_type: "text/html" }] }),
    ]);
    saveSpy.mockRestore();

    const [a1] = await f.staged(tk1.id);
    mo(a1, { kind: "file", name: "页.html", size: Buffer.byteLength(artHtml) });
    eq(impSt, ["running"]);
    eq((await snapState(f.hub)).workerArtifacts?.[tk1.id]?.map((e) => e.id), [a1!.id]);
    eq(manifest(f.mainReqs.at(-1)!), [expect.objectContaining({ asset_id: a1!.id })]);
    await f.expectPriv(tH.id, a1!);

    await f.reopen();
    eq((await f.staged(tk1.id)).map((e) => e.id), [a1!.id]);
    await f.expectPriv(tH.id, a1!);

    fs.rmSync(tk1.workspaceDir, { recursive: true });
    const rdSpy = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv");
    eq((await f.inspPub(tH.id, artHtml)).assetId, a1!.id);
    expect(rdSpy).not.toHaveBeenCalled();
    const dl = await f.read(a1!);
    eq([dl.status, dl.headers.get("x-content-type-options"), dl.text], [200, "nosniff", artHtml]);
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment;/);
    const conv = await f.hub.harness.conversation(tH.conversationId as typeof f.hub.rootConversation.id, ctx);
    const pubAssets = (await conv!.entries({ order: "ascending" }, 100, undefined, ctx)).items
      .filter(ContentPublicationEntry.is).flatMap((e) => e.data.parts).filter((p) => "assetId" in p);
    expect(pubAssets).toHaveLength(1);
    await f.reopen();
    eq(assetParts((await f.hub.getTopicView(tH.id)).messages).map((p) => p.assetId), [a1!.id]);

    f.resetRouter();
    let stId = "";
    const { topic: tSelf, tk: tk2, v: h2 } = await f.runCase("Self", "no-self", [
      wFile(), () => wPub({ path: "index.html", caption: "self" }),
      (req) => {
        const rec = toolData(req, "kulo_publish_asset");
        eq(rec.status, "pending_review");
        stId = rec.id;
        return toolTurn("kulo_inspect_asset", { asset_id: stId });
      },
      (req) => {
        ok(lastTool(req, "kulo_inspect_asset").isError);
        expect(contentText(lastTool(req, "kulo_inspect_asset").content)).toMatch(/只有主 Agent|not available/);
        return reportTurn("approved=true");
      },
    ]);
    no(h2!.messages.some((m) => m.text.includes("approved=true")));
    eq((await f.staged(tk2.id)).map((e) => e.id), [stId]);
    await f.expectPriv(tSelf.id, (await f.staged(tk2.id))[0]!);

    let natId = "";
    await f.runCase("Nat", "nat-fin", [
      wFile(), () => wPub({ path: "index.html" }),
      (req) => {
        natId = toolData(req, "kulo_publish_asset").id;
        return textTurn("staged");
      },
    ]);
    eq(manifest(f.mainReqs.at(-1)!).map((e) => e.asset_id), [natId]);

    let rejPng!: ChatAttachment;
    f.routerSteps([
      (req) => toolTurn("kulo_inspect_asset", { asset_id: manifest(req)[0]!.asset_id }),
      (req) => {
        eq(lastTool(req, "kulo_inspect_asset").content, expect.arrayContaining([{ type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") }]));
        return textTurn("needs-fix");
      },
    ]);
    const { topic: tRej } = await f.runCase("Rej", "rej-png", [async () => {
      rejPng = await f.savePng("r.png", "conv");
      return reportTurn("img", { files: [{ asset_id: rejPng.id }] });
    }], { mode: "ready" });
    await f.view(tRej.id, (m) => m.some((x) => x.text.includes("needs-fix")) && assetParts(m).length === 0);
    await f.expectPriv(tRej.id, rejPng);

    f.resetRouter();
    let appPng!: ChatAttachment;
    const { topic: tApp } = await f.runCase("App", "app-png", [async () => {
      appPng = await f.savePng("a.png", "ticket");
      return reportTurn("img", { files: [{ asset_id: appPng.id }] });
    }]);
    const impSpy = vi.spyOn(f.hub.uploads, "saveUploadStream");
    mo(await f.inspPub(tApp.id, TINY_PNG), { type: "image", assetId: appPng.id });
    eq(impSpy.mock.calls.length, 0);

    f.resetRouter();
    const { tk: tkMix } = await f.runCase("Mix", "mix", [
      async () => wPub({ asset_id: (await f.savePng("e.png", "conv")).id }), wFile(), wDone("index.html"),
    ]);
    eq((await f.staged(tkMix.id)).map((a) => a.name).sort(), ["e.png", "index.html"]);
  }, 45_000);

  it.skipIf(!hasSandbox)("handles project/scratch cache, failures, cross-topic, deletion", async () => {
    const f = await openArtHub();
    const [oDir, rDir] = [j(f.dir, "p/o"), j(f.dir, "p/r")];
    for (const d of [oDir, rDir]) fs.mkdirSync(d, { recursive: true });
    const proj = await f.hub.projects.create({ commandId: "pa", name: "P", deviceId: "local", workspaceDir: oDir });

    const { topic: tP, tk: tkP } = await f.runCase("P", "p-a", [wFile(), wDone("index.html")], { projId: proj.id });
    const [pAsset] = await f.staged(tkP.id);
    await rej(f.hub.projects.patch(proj.id, { workspaceDir: rDir, expectedRevision: proj.revision }), { code: "project_tasks_running" });
    await f.hub.applyStagedChanges({ commandId: "ap-p", ticketId: tkP.id });

    const { topic: tSt, tk: tkSt } = await f.runCase("S", "st-a", [wFile("stale.html"), wDone()], { projId: proj.id });
    await f.hub.applyStagedChanges({ commandId: "ap-s", ticketId: tkSt.id });

    let scPath = "";
    const { topic: tSc, tk: tkSc } = await f.runCase("SC", "sc-a", [
      async () => {
        scPath = j((await f.latestT()).scratchDir!, "sc.html");
        return wWrite(scPath, artHtml);
      },
      () => reportTurn("s", { files: [{ path: scPath }] }),
    ], { projId: proj.id });
    no(scPath.startsWith(proj.workspaceDir));
    await f.expectPriv(tSc.id, (await f.staged(tkSc.id))[0]!);

    await f.hub.projects.patch(proj.id, { workspaceDir: rDir, expectedRevision: proj.revision });
    const rSpy = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv");
    eq([(await f.inspPub(tP.id, artHtml)).assetId, rSpy.mock.calls.length], [pAsset!.id, 0]);
    await f.expectPubFail(tSt.id, { ticket_id: tkSt.id, path: "stale.html" }, "old", "授权已变化");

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
        return textTurn("[RECOVERY_OK]");
      },
    ]);
    await f.runCase("F", "f-m", [wDone("missing.html")], { mode: "fail" });
    await waitFor(() => inspF, 12_000);

    f.resetRouter();
    const { tk: tkPF } = await f.runCase("PF", "f-p", [() => wPub({ path: "A.html" }), wFile("B.html"), wDone("B.html")], { mode: "fail" });
    const { tk: tkFix } = await f.runCase("Fix", "f-f", [() => wPub({ path: "A.html" }), wFile("A.html"), wDone("A.html")], { mode: "ready" });
    eq([(await f.staged(tkPF.id))[0]?.name, (await f.staged(tkFix.id))[0]?.name], ["B.html", "A.html"]);

    const other = await f.hub.createTopic("O");
    const { topic: own, tk: tkOld } = await f.runCase("Own", "o-f", [wFile("old.html"), wDone()]);
    await f.expectPubFail(other.id, { ticket_id: tkOld.id, path: "old.html" }, "s1");

    const privImg = await f.savePng("p.png", "conv", own.conversationId);
    await f.expectPubFail(other.id, { asset_id: privImg.id }, "s2", undefined, 2);
    eq(f.hub.uploads.getUpload(privImg.id)!.record.referenceScopes, [`conversation:${own.conversationId}`]);
    await f.expectPubFail("root", { asset_id: "att_miss" }, "u");

    let inspA!: ChatAttachment;
    f.routerSteps([
      () => toolTurn("kulo_inspect_asset", { ticket_id: tkOld.id, path: "old.html" }),
      async (req) => {
        const d = toolData(req, "kulo_inspect_asset");
        mo(d, { inspection: "text", contentProvided: true, text: artHtml });
        inspA = d.asset;
        await f.expectPriv(own.id, inspA);
        return wPub({ asset_id: inspA.id });
      },
      () => textTurn("delivered"),
    ]);
    await f.hub.sendUserMessage("rev", { topicId: own.id });
    eq(assetParts((await f.view(own.id, (m) => assetParts(m).length === 1)).messages)[0]!.assetId, inspA.id);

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
    await sendAndWait(f.hub, "pub", { topicId: tDel.id });
    await delP;
    eq(imp && f.hub.uploads.getUpload(imp.id)!.record.referenceScopes, []);
    eq((await f.read(imp!)).status, 403);
  }, 45_000);

  it("extracts deliverable refs, guards security, enforces HTTP CSP", async () => {
    const okV = <T>(value: T) => ({ ok: true as const, value });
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
      const read = vi.fn(async (o: number, l: number) => okV(bytes.subarray(o, o + l)));
      const info = (v: string) => (entries.has(v) ? okV({ ...entries.get(v)! }) : nf);
      const env = {
        id: "rem", cwd: ws,
        absolutePath: vi.fn(async (v: string) => okV(path.posix.resolve(ws, v))),
        canonicalPath: vi.fn(async (v: string) => (entries.has(path.posix.resolve(ws, v)) ? okV(path.posix.resolve(ws, v)) : nf)),
        joinPath: vi.fn(async (p: string[]) => okV(path.posix.join(...p))),
        fileInfo: vi.fn(async (v: string) => info(v)),
        openBinaryReader: vi.fn(async (v: string) => okV({ info: async () => info(v), read, close: closes } as BinaryReader)),
      } as unknown as ExecutionEnv;
      const options: TaskDeliverableOptions = {
        env, protectedPaths: [], context: ctx,
        ticket: { id: "T-4", workspaceDir: ws, scratchDir: scr, latestReport: { state: "ready", summary: report, at: 1 } },
        assertAuthorized: vi.fn(async () => { if (!active) throw new DelivErr(403, "revoked", "rev"); }),
      };
      return { env, options, entries, bytes, tgt, scr, read, closes, revoke: () => { active = false; } };
    };

    const refText = "`/rem/ws/中文 页.html`、[报](r/f.pdf)。https://e.test/p.json";
    eq(repRefs({ state: "ready", summary: "index.html", deliverable: refText, at: 1 }), ["/rem/ws/中文 页.html", "r/f.pdf", "index.html"]);
    eq(repRefs({ state: "ready", summary: "见下方结论", at: 1 }), []);

    const f = mockDeliv("已保存 index.html 和 result.txt");
    f.entries.set(`${f.scr}/result.txt`, { path: `${f.scr}/result.txt`, name: "result.txt", kind: "file", size: f.bytes.length, mtimeMs: 1 });
    const snap = await listDeliv(f.options);
    eq(snap.files.map((x) => x.name), ["index.html", "result.txt"]);
    expect(snap.files[0]!.url).toMatch(/^\/api\/tickets\/T-4\/deliverables\/[a-f\d]{32}$/);
    mo(snap.files[0], { mimeType: "text/html", size: f.bytes.length, previewable: true });
    eq(Buffer.from((await readDeliv(f.options, snap.files[0]!.id)).bytes), f.bytes);
    expect(f.env.openBinaryReader).toHaveBeenCalledWith(f.tgt, { noFollow: true }, ctx);
    expect(f.closes).toHaveBeenCalledTimes(1);

    const fm = mockDeliv("已保存 missing.html 和 index.html");
    const sm = await listDeliv(fm.options);
    eq(sm.missing, ["missing.html"]);
    fm.entries.delete(fm.tgt);
    await rej(readDeliv(fm.options, sm.files[0]!.id), { status: 404, code: "task_deliverable_not_found" });
    await rej(readDeliv(fm.options, "../index.html"), { status: 404 });

    for (const ref of ["../out.html", "/out/r.html", ".priv/r.html", "credentials.json"]) {
      const fd = mockDeliv(`已保存 \`${ref}\``);
      await rej(listDeliv(fd.options), { status: 403 });
      expect(fd.env.openBinaryReader).not.toHaveBeenCalled();
    }

    const fsym = mockDeliv();
    fsym.entries.set(fsym.tgt, { ...fsym.entries.get(fsym.tgt)!, kind: "symlink" });
    await rej(listDeliv(fsym.options), { code: "execution_symlink_denied" });
    fsym.entries.set(fsym.tgt, { ...fsym.entries.get(fsym.tgt)!, kind: "file" });
    fsym.options.protectedPaths = ["/rem/ws"];
    await rej(listDeliv(fsym.options), { status: 403 });

    const fbig = mockDeliv();
    fbig.entries.set(fbig.tgt, { ...fbig.entries.get(fbig.tgt)!, size: MAX_DELIV + 1 });
    await rej(listDeliv(fbig.options), { status: 413 });
    await rej(readDeliv(fbig.options, "a".repeat(32)), { status: 413 });

    for (const [mode, exp] of [["revoke", { status: 403 }], ["mtime", { status: 409, code: "task_deliverable_changed" }]] as const) {
      const fr = mockDeliv();
      const { files } = await listDeliv(fr.options);
      fr.read.mockImplementationOnce(async (o, l) => {
        if (mode === "revoke") fr.revoke();
        else fr.entries.get(fr.tgt)!.mtimeMs += 1;
        return okV(fr.bytes.subarray(o, o + l));
      });
      await rej(readDeliv(fr.options, files[0]!.id), exp);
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
    eq([dl.status, readSpy.mock.calls[0]!.slice(0, 2), dl.text], [200, ["T-1", id], bytes.toString()]);
    ok(readSpy.mock.calls[0]![2]!.abortSignal instanceof AbortSignal);
    eq(
      ["content-type", "content-security-policy", "x-content-type-options", "cache-control"].map((h) => dl.headers.get(h)),
      ["text/html", "default-src 'none'; sandbox", "nosniff", "no-store"],
    );
    expect(dl.headers.get("content-disposition")).toContain("attachment; filename*=UTF-8''");
    listSpy.mockRestore();
    readSpy.mockRestore();

    await seedKuloTicket(fx.hub, "rem", "T-1", {
      status: "ready", workspaceDir: "/rem/ws", workerConversationId: 900, latestReport: { state: "ready", summary: "text", at: 1 },
    });
    const edit = (fn: (s: any) => void) => fx.hub.harness.commit(async (tx) => fn(await tx.doc(KuloStateDoc)), ctx);
    const crEnv = vi.spyOn(fx.hub.envManager, "createWorkerExecutionEnv");
    eq([await fx.hub.listTicketDeliverables("T-1"), crEnv.mock.calls.length], [{ files: [] }, 0]);

    await edit((s) => Object.assign(s.tickets["T-1"]!, {
      projectId: "p", grantRevision: 1, directoryId: "d", latestReport: { state: "ready", summary: "已保存 index.html", at: 2 },
    }));
    vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockReturnValue({ online: true } as never);
    vi.spyOn(fx.hub.projects, "get").mockResolvedValue({ id: "p", grantRevision: 2, workspaceDir: "/rem/ws", deviceId: "rem", directoryId: "d" } as never);
    const authSpy = vi.spyOn(fx.hub.projects, "ensureAuthorized");
    const denied = await fx.api!.get<{ code: string }>("/api/tickets/T-1/deliverables");
    eq([denied.status, denied.data.code, crEnv.mock.calls.length, authSpy.mock.calls.length], [403, "task_deliverable_scope_changed", 0, 0]);

    const att = fx.hub.uploads.saveUpload({ name: "发.html", mimeType: "text/html", bytes: Buffer.from("<!doctype html>") });
    await edit((s) => {
      s.tickets["T-1"]!.latestReport!.attachments = [att];
    });
    mo((await fx.hub.listTicketDeliverables("T-1")).files, [{ id: att.id, url: att.url, name: att.name, previewable: true }]);
    expect(crEnv).not.toHaveBeenCalled();
  });
});
