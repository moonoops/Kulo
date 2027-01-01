import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrustedLocalExecutionEnv } from "../packages/env/src/trusted-execution.js";
import { canPreviewArtifact, computerAccess } from "../packages/hub/src/execution-capabilities.js";
import { createExternalAgentToolHandler, type ExternalAgentToolHost } from "../packages/hub/src/external-agent-tools.js";
import { reportDraft } from "../packages/hub/src/external-report-files.js";
import { memberToolNames } from "../packages/hub/src/member-execution-tools.js";
import { isToolSurfaceAllowed, type ToolSurfaceRuntimeState } from "../packages/hub/src/tool-surface.js";
import { previewTaskArtifact } from "../packages/hub/src/artifact-preview.js";
import { bindArtifactPreviews, stageArtifactPreview } from "../packages/hub/src/artifact-evidence.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { evaluateWorkVerification } from "../packages/hub/src/work-verification.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const name = "kulo_artifact";
const args = { action: "preview", path: "draft.html" };
const settings = { browserEnabled: true, desktopEnabled: false };
const runtime = { audience: "computer-worker", artifactPreviewEnabled: true } as ToolSurfaceRuntimeState;
const ticket = {
  id: "T", status: "running", executionDomain: "computer", envId: "local", workerConversationId: 7,
  runEpoch: 2, workspaceDir: "/workspace", scratchDir: "/scratch", executionVersion: "member-v2",
  role: "person", originConversationId: 1, originTopicId: "root",
  executionRoute: { version: 1, kind: "own", sourceEntryIds: [2], revision: 1, requiredMemberIds: [] },
  memberExecution: { version: 1, memberId: "person", mode: "self", scope: "private", authorId: "person",
    grantKey: "grant", sourceEntryId: 2 },
} as P.TicketRecord;
const external = { ...ticket, externalExecution: { binding: { kind: "acp", envId: "local" }, runId: "run" } } as P.TicketRecord;
const device = makeEnvDescriptor({ capabilities: ["worker-isolation", P.ARTIFACT_PREVIEW_CAPABILITY] });
const html = "<h1>Draft</h1>";
function tempRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-preview-")));
  dirs.push(root);
  return root;
}
function fixture() {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, "draft.html"), html);
  const t = { ...ticket, scratchDir: root };
  const env = new TrustedLocalExecutionEnv({ id: "t", cwd: root, blockedEnvNames: () => [] });
  const render = vi.fn(async (_id: string, req: P.ArtifactPreviewRequest) => ({
    version: 1 as const, views: req.widths.map(width => ({ width, height: 640, pageErrors: 0, blocked: 0, contentWidth: 980 })),
  }));
  const current = vi.fn(async () => t);
  const opts = { current, env, ticket: t, uploads: {} as never, images: false, protectedPaths: [],
    manager: { getEnvDescriptor: () => device, requestArtifactPreview: render }, ctx };
  return { opts, t, root, render, current };
}

function projectFixture(acp = false, staged = false) {
  const { root, opts, render } = fixture();
  const workspaceDir = tempRoot(), cwd = staged ? tempRoot() : workspaceDir;
  fs.writeFileSync(path.join(cwd, args.path), "<h1>Project</h1>");
  const t: P.TicketRecord = { ...ticket, scratchDir: root, workspaceDir, projectId: "project", workspaceEpoch: 1 };
  if (acp) {
    t.externalExecution = { ...external.externalExecution!, ...(staged && { workspaceMode: "staged", stagedCwd: cwd }) };
  } else if (staged) t.workspaceStaging = { mode: "staged", stagedCwd: cwd };
  const current = vi.fn(async () => t);
  const env = (dir: string) => new TrustedLocalExecutionEnv({ id: "t", cwd: dir, blockedEnvNames: () => [] });
  return { t, cwd, root, current, render, opts: { ...opts, ticket: t, current, env: acp ? env : env(cwd) } };
}

describe("authorized optional artifact preview", () => {
  it("is offered only to explicitly enabled execution sessions", () => {
    expect(canPreviewArtifact(device, settings, ticket)).toBe(true);
    expect(canPreviewArtifact(device, settings, external)).toBe(true);
    // A device can render offline but lack the isolated file channel that supplies the bytes.
    const rendererOnly = { ...device, capabilities: [P.ARTIFACT_PREVIEW_CAPABILITY] };
    expect(canPreviewArtifact(rendererOnly, settings, external)).toBe(false);
    expect(canPreviewArtifact(rendererOnly, settings, ticket)).toBe(false);
    expect(computerAccess(device, settings).capabilities).not.toContain(P.ARTIFACT_PREVIEW_CAPABILITY);
    expect(computerAccess(device, settings, { ...ticket, readOnly: true }).capabilities).not.toContain(P.ARTIFACT_PREVIEW_CAPABILITY);
    expect(computerAccess(device, settings, ticket).capabilities).toContain(P.ARTIFACT_PREVIEW_CAPABILITY);
    expect(memberToolNames(ticket, true, () => runtime).has(name)).toBe(true);
    for (const audience of ["chat", "settings", "computer-subagent", "android-worker"] as const) {
      expect(isToolSurfaceAllowed(name, { ...runtime, audience })).toBe(false);
    }
    for (const d of [undefined, { ...device, id: "elsewhere" }, { ...device, capabilities: ["agent-browser"] }, { ...device, online: false }]) {
      expect(canPreviewArtifact(d, settings, ticket)).toBe(false);
    }
    expect(canPreviewArtifact(device, { ...settings, browserEnabled: false }, ticket)).toBe(false);
    for (const t of [{ ...ticket, readOnly: true }, { ...ticket, executionRoute: undefined },
      { ...ticket, memberExecution: { ...ticket.memberExecution!, previewOnly: true } },
      { ...ticket, memberExecution: undefined }, { ...ticket, schedule: {} }]) {
      expect(canPreviewArtifact(device, settings, t as P.TicketRecord)).toBe(false);
      expect(memberToolNames(t as P.TicketRecord, true, () => runtime).has(name)).toBe(false);
    }
    expect(memberToolNames(ticket, false, () => runtime).has(name)).toBe(false);
    expect(memberToolNames(ticket, true, () => ({ ...runtime, artifactPreviewEnabled: false })).has(name)).toBe(false);
  });
  it("reads from the session file root exactly once and never forwards a filename to Env", async () => {
    const { opts, render } = fixture();
    const output = await previewTaskArtifact(opts, { ...args, widths: [360, 1024] });
    expect(render).toHaveBeenCalledExactlyOnceWith("local", { html, widths: [360, 1024], motion: false, images: false }, undefined);
    expect(output).toMatchObject({ views: [{ width: 360, overflow: true }, { width: 1024, overflow: false }] });
    expect(JSON.stringify(output)).not.toContain(html);
    expect(JSON.stringify(output)).not.toContain("passed");
    expect(JSON.stringify(output)).not.toContain("attachments");
  });
  it.each([
    { acp: false, staged: false }, { acp: true, staged: false },
    { acp: false, staged: true }, { acp: true, staged: true },
  ])("selects one authorized root, even with duplicate draft names (acp=$acp, staged=$staged)", async ({ acp, staged }) => {
    const { opts, render, root, cwd } = projectFixture(acp, staged);
    for (const input of [args, { ...args, root: "cwd" }, { ...args, root: "scratch" }]) await previewTaskArtifact(opts, input);
    expect(render.mock.calls.map(([, req]) => req)).toEqual(["<h1>Project</h1>", "<h1>Project</h1>", html]
      .map(html => ({ html, widths: [1024], motion: false, images: false })));
    fs.renameSync(path.join(root, args.path), path.join(root, "scratch-only.html"));
    await expect(previewTaskArtifact(opts, { ...args, root: "scratch" })).rejects.toThrow();
    await expect(previewTaskArtifact(opts, { ...args, path: "scratch-only.html" })).rejects.toThrow();
    await expect(previewTaskArtifact(opts, { ...args, root: "scratch", path: path.join(cwd, args.path) })).rejects.toThrow();
    expect(render).toHaveBeenCalledTimes(3);
  });
  it("never infers a scratch root or reads task inputs or linked roots", async () => {
    const { t, opts, render, cwd, root } = projectFixture();
    fs.mkdirSync(path.join(root, "inputs"));
    fs.writeFileSync(path.join(root, "inputs", args.path), html);
    fs.symlinkSync(root, path.join(cwd, "link"));
    const input = { ...args, root: "scratch" };
    await expect(previewTaskArtifact(opts, { ...input, path: "inputs/draft.html" })).rejects.toThrow();
    await expect(previewTaskArtifact(opts, { ...input, root })).rejects.toThrow();
    for (const scratchDir of [undefined, "", ".", path.join(cwd, "link")]) {
      t.scratchDir = scratchDir;
      await expect(previewTaskArtifact(opts, input)).rejects.toThrow();
    }
    t.scratchDir = root;
    t.workspaceStaging = { mode: "staged", stagedCwd: cwd, discardedAt: 1 };
    await expect(previewTaskArtifact(opts, input)).rejects.toThrow();
    expect(render).not.toHaveBeenCalled();
  });
  it("rechecks scratch, workspace and staging grants before rendering and releasing observations", async () => {
    const { t, opts, render, current } = projectFixture(false, true);
    for (const change of [{ workspaceEpoch: 2 }, { scratchDir: tempRoot() }, { workspaceStaging: undefined }]) {
      const replaced = { ...t, ...change };
      current.mockResolvedValueOnce(t).mockResolvedValueOnce(replaced);
      await expect(previewTaskArtifact(opts, { ...args, root: "scratch" })).rejects.toThrow();
      expect(render).not.toHaveBeenCalled();
      current.mockResolvedValueOnce(t).mockResolvedValueOnce(t).mockResolvedValueOnce(replaced);
      await expect(previewTaskArtifact(opts, { ...args, root: "scratch" })).rejects.toThrow();
      expect(render).toHaveBeenCalledOnce();
      render.mockClear();
    }
  });
  it.each([false, true])("binds scratch evidence only to the selected path, even for an identical staged copy (acp=%s)", async acp => {
    const { t, opts, cwd, root } = projectFixture(acp, true);
    fs.writeFileSync(path.join(cwd, args.path), html);
    const uploads = new KuloUploadStore(tempRoot());
    const asset = uploads.saveUpload({ name: args.path, mimeType: "text/html", bytes: Buffer.from(html), ownerId: "agent:7" });
    uploads.bindAttachments([asset], "ticket:T", "agent:7");
    await previewTaskArtifact({ ...opts, uploads }, { ...args, root: "scratch" });
    const evidence = (dir: string) => {
      const file = path.join(dir, args.path);
      const source = acp ? reportDraft(t, dir === cwd ? args.path : file).resolvedPath : file;
      stageArtifactPreview(t, source, asset, uploads);
      const ready: P.TicketRecord = { ...t, status: "ready",
        latestReport: { state: "ready", summary: "done", at: 2, attachments: [asset] } };
      ready.verification = evaluateWorkVerification({ ticket: ready, authorizationCurrent: true, now: 3 });
      bindArtifactPreviews(ready, uploads);
      return JSON.stringify(ready.verification);
    };
    expect(evidence(cwd)).not.toContain("ev:preview:");
    expect(evidence(root)).toContain("ev:preview:T:e2:");
  });
  it("rejects bad paths, hidden files, symlinks, oversized snapshots, invalid text, inputs and unconfirmed staged roots", async () => {
    const { root, opts, render } = fixture();
    fs.symlinkSync(path.join(root, args.path), path.join(root, "link.html"));
    fs.mkdirSync(path.join(root, "inputs"));
    fs.writeFileSync(path.join(root, "inputs/in.html"), html);
    fs.writeFileSync(path.join(root, ".hidden.html"), html);
    fs.writeFileSync(path.join(root, "big.html"), Buffer.alloc(P.ARTIFACT_PREVIEW_MAX_HTML_BYTES + 1));
    fs.writeFileSync(path.join(root, "bad.html"), Buffer.from([0xff]));
    for (const p of ["https://example.org", "../a.html", "link.html", ".hidden.html", "big.html", "bad.html", "inputs/in.html"]) {
      await expect(previewTaskArtifact(opts, { ...args, path: p })).rejects.toThrow();
    }
    await expect(previewTaskArtifact({ ...opts, ticket: { ...external, workspaceDir: root,
      externalExecution: { ...external.externalExecution!, workspaceMode: "staged" } } }, args)).rejects.toThrow();
    expect(render).not.toHaveBeenCalled();
  });
  it("does not release an observation if the grant changed, a run was stopped or the device changed", async () => {
    for (const change of [{ runEpoch: 3 }, { envId: "other" }, { status: "stopped" }, { cleanupPending: true },
      { memberExecution: { ...ticket.memberExecution!, grantKey: "revoked" } }]) {
      const { opts, t, render, current } = fixture();
      render.mockImplementationOnce(async () => {
        current.mockResolvedValue({ ...t, ...change } as P.TicketRecord);
        return { version: 1, views: [{ width: 1024, height: 680, pageErrors: 0, blocked: 0, contentWidth: 900 }] };
      });
      await expect(previewTaskArtifact(opts, args)).rejects.toThrow();
      expect(render).toHaveBeenCalledOnce();
    }
  });
  it("does not render after revocation or abort and rejects a response for the wrong conditions", async () => {
    const { opts, t, render, current } = fixture();
    const ac = new AbortController();
    ac.abort();
    await expect(previewTaskArtifact({ ...opts, ctx: withAbortSignal(ac.signal, ctx) }, args)).rejects.toThrow();
    current.mockResolvedValueOnce({ ...t, readOnly: true });
    await expect(previewTaskArtifact(opts, args)).rejects.toThrow();
    expect(render).not.toHaveBeenCalled();
    render.mockResolvedValueOnce({ version: 1, views: [] });
    await expect(previewTaskArtifact(opts, args)).rejects.toThrow();
  });
  it("keeps bad ACP arguments local and executes one corrected action", async () => {
    const artifact = vi.fn(async () => ({ views: [] }));
    const handler = createExternalAgentToolHandler({ read: async () => ({ ticket: external, children: {} }),
      artifact } as unknown as ExternalAgentToolHost);
    const call = { runId: "run", envId: "local", taskId: "T", runEpoch: 2, name };
    await expect(handler({ ...call, args: { ...args, url: "file:///" } })).rejects.toMatchObject({ code: "invalid_task_tool_arguments" });
    expect(artifact).not.toHaveBeenCalled();
    await expect(handler({ ...call, args })).resolves.toMatchObject({ views: [] });
    expect(artifact).toHaveBeenCalledOnce();
  });
});
