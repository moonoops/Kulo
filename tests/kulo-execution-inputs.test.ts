import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ARTIFACT_PREVIEW_CAPABILITY, mcpReceipt, type TicketRecord } from "@kulo/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { executionAction } from "../packages/hub/src/execution-actions.js";
import { executionFileHash } from "../packages/hub/src/execution-files.js";
import { previewTaskArtifact } from "../packages/hub/src/artifact-preview.js";
import { reportDraft } from "../packages/hub/src/external-report-files.js";
import { bindExecutionInputs, materializeExecutionInputs, preparedInputDigest, prepareExecutionInputs } from "../packages/hub/src/execution-inputs.js";
import { KuloStateDoc, ensureDefaultRootTopic, type KuloDurableState } from "../packages/hub/src/state.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { isWorkerRelayOriginCurrent, workerRelayKey } from "../packages/hub/src/scheduler-relay.js";
import { evaluateWorkVerification } from "../packages/hub/src/work-verification.js";
import { memberGrantKey } from "../packages/hub/src/workspace-binding.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { useTempDir } from "./helpers/temp-env.js";

const contents = ["α,β\n".repeat(51_000), "same name, different file", "private data with MASK_ME_SAMPLE"];
async function fixture(html = false) {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, ctx);
  onTestFinished(async () => { await harness.close(ctx); });
  const scratch = useTempDir(), uploads = new KuloUploadStore(useTempDir());
  const agent = { model: { provider: "openai", modelId: "test-model" } };
  const origin = await harness.root(ctx, { agent });
  const owner = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const downstream = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
  const ownerId = "agent:" + worker.id;
  const files = contents.map(text => uploads.saveUpload({ name: "measurements.csv", mimeType: "text/csv", ownerId, bytes: Buffer.from(text) }));
  if (html) files.push(uploads.saveUpload({ name: "报告.html", mimeType: "text/html", ownerId, bytes: Buffer.from("<h1>Report</h1>") }));
  uploads.bindAttachments(files, "ticket:C", ownerId);
  uploads.bindAttachments(files, "conversation:" + worker.id, ownerId);
  await harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
    ensureDefaultRootTopic(st);
    const assistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "medium" as const };
    Object.assign(cfg.model, assistant);
    st.workspaceAgents = {};
    for (const [id, role, workerId] of [["P","kulo",+owner.id], ["C","neon",+worker.id], ["D","astra",+downstream.id]] as const) {
      const scratchDir = path.join(scratch, id);
      fs.mkdirSync(scratchDir);
      if (role !== "kulo") {
        st.workspaceAgents[role] = { id: role, name: role, revision: 1, topicId: role, instructions: "", memory: "", assistant };
        st.topics![role] = { id: role, title: role, createdAt: 1, updatedAt: 1, conversationId: workerId + 100 };
      }
      const t: TicketRecord = {
        id, role, commandId: id, title: id, goal: "test", scope: "test", status: id === "C" ? "ready" : "running",
        runEpoch: 1, createdAt: 1, updatedAt: 1, originTopicId: "root", originConversationId: +origin.id,
        workerConversationId: workerId, executionDomain: "computer", envId: id === "D" ? "remote" : "local",
        workspaceDir: scratchDir, scratchDir, readOnly: !html && id === "P", executionVersion: "member-v2",
        executionRoute: id === "P" ? { version: 1, kind: "own", sourceEntryIds: [1], revision: 1, requiredMemberIds: ["neon", "astra"] }
          : { version: 1, kind: "assignment", parentId: "P", revision: 1, parentEpoch: 1 },
        agentAssignment: { source: "manual", agentId: role },
        memberExecution: { version: 1, memberId: role, authorId: "kulo", name: role, instructions: "", scope: "private",
          mode: id === "P" ? "self" : "delegated", sourceEntryId: 1, assistant, grantKey: memberGrantKey(assistant, {}, cfg.model)! },
      };
      st.conversationToTicket[workerId] = id;
      await captureDelegation(tx, t, t.commandId);
      if (t.executionRoute?.kind === "assignment" && id === "C") {
        t.latestReport = { at: 2, state: "ready", summary: "unshared working notes", attachments: files };
        t.verification = evaluateWorkVerification({ ticket: t, authorizationCurrent: true, now: 3 });
        t.executionRoute.receipt = { key: workerRelayKey(t), runEpoch: 1, receivedAt: 2 };
      }
      st.tickets[id] = t;
    }
  }, ctx);
  let online = true;
  const env = vi.fn((_id: string, cwd: string) => new NodeExecutionEnv({ cwd }));
  const d = {
    harness, uploads, connectionManager: { knownSecrets: ["MASK_ME_SAMPLE"] },
    envManager: { getEnvDescriptor: () => ({ online }), createExecutionEnv: env } as never,
    redact: (text: string) => text.replaceAll("MASK_ME_SAMPLE", "[hidden]"),
    runtimeGates: {} as never, workerOps: {} as never, dispatch: vi.fn(),
  };
  const ticket = async (id: string) => (await harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  const parent = await ticket("P");
  const edit = (change: (s: KuloDurableState) => void) =>
    harness.commit(async tx => change(await tx.doc(KuloStateDoc)), ctx);
  const action = (args: Record<string, unknown>, budget?: number) =>
    executionAction(d, parent, "kulo_work", args, "test", false, ctx, budget);
  const inspected = await action({ action: "inspect", task_id: "C" }) as { result_refs: { asset_id: string; ref: string }[] };
  expect(inspected.result_refs.map(i => i.asset_id)).toEqual(files.map(f => f.id));
  const refs = inspected.result_refs.map(i => i.ref);
  const bind = async (refs: string[]) => harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc), t = st.tickets.D!, r = t.executionRoute;
    if (r?.kind !== "assignment") throw Error("wrong route");
    r.inputs = await bindExecutionInputs(tx, uploads, st.tickets.P!, t, refs);
  }, ctx);
  const accept = () => action({ action: "accept", task_id: "C", feedback: "verified" });
  const prepare = (refs: string[]) => prepareExecutionInputs(d, parent, refs, ctx);
  return { d, env, files, inspected, parent, refs, ticket, action, accept, prepare, bind, edit, scratch, offline: () => { online = false; } };
}

describe("approved execution inputs", () => {
  it("checks the native worker's separate managed input directory and invalidates stale prepares", async () => {
    const f = await fixture();
    const device = { id: "local", online: true, rootDir: f.scratch, executionKind: "pi-env" };
    const d = { ...f.d, envManager: { getEnvDescriptor: () => device, createExecutionEnv: f.env } as never };
    const scratchDir = path.join(f.scratch, "scratch", "P");
    await d.harness.commit(async tx => {
      const cfg = await tx.doc(KuloSettingsDoc), t = (await tx.doc(KuloStateDoc)).tickets.P!;
      const clientId = "antigravity:local", modelId = "example";
      const binding = { kind: "antigravity" as const, envId: "local", verifiedAt: 1 };
      cfg.externalClients = { [clientId]: { ...binding, id: clientId, updatedAt: 1, models: [{ id: modelId, name: modelId }] } };
      const m = t.memberExecution!;
      m.assistant = { ...m.assistant, mainBrain: { provider: "acp:antigravity", clientId, modelId } };
      m.grantKey = memberGrantKey(m.assistant, cfg.externalClients, cfg.model)!;
      t.externalExecution = { binding, clientId, modelId, runId: "native-test", workspaceMode: "read_only" };
      t.scratchDir = scratchDir;
      await captureDelegation(tx, t, t.commandId);
    }, ctx);
    const parent = await f.ticket("P");
    const prepare = () => prepareExecutionInputs(d, parent, [f.refs[0]!], ctx);
    const first = (await prepare()).receipts[0]!;
    expect(first).toMatchObject({ status: "prepared", reused: false });
    if (first.status !== "prepared") throw Error("No input");
    expect(path.dirname(first.path)).toBe(path.join(scratchDir, "inputs"));
    expect(fs.readdirSync(parent.workspaceDir)).toEqual([]);
    const reader = new NodeExecutionEnv({ cwd: parent.workspaceDir });
    expect(await executionFileHash(reader, first.path, first.size, ctx, async () => {})).toBe(first.sha256);
    expect(await prepare()).toMatchObject({ receipts: [{ status: "prepared", reused: true }] });
    device.rootDir = useTempDir();
    expect(await prepare()).toMatchObject({ receipts: [{ status: "failed" }] });
    device.rootDir = f.scratch;
    await f.edit(st => { st.tickets.P!.externalExecution!.runId = "next-run"; });
    expect(await prepare()).toMatchObject({ receipts: [{ status: "failed" }] });
    expect(f.env).toHaveBeenCalledTimes(2);
  });

  it("prepares individually verified originals once, without paginating, echoing, rebinding or overwriting them", async () => {
    const f = await fixture(), [one, two] = f.refs;
    const initial = f.files.map(file => f.d.uploads.getUpload(file.id)!.record.referenceScopes);
    const args = { action: "prepare", inputs: [...f.refs, "result_" + "1".repeat(64)] };
    const result = await f.action(args) as { receipts: { path?: string; ref: string }[] };
    expect(result.receipts).toMatchObject([{ ref: one, status: "prepared", reused: false }, { ref: two, status: "prepared", reused: false },
      { status: "view_only" }, { status: "failed" }]);
    for (const i of [0, 1]) expect(fs.readFileSync(result.receipts[i]!.path!, "utf8")).toBe(contents[i]);
    expect(JSON.stringify(result)).not.toMatch(/α,β|same name|MASK_ME_SAMPLE|unshared working notes/);
    expect(result.receipts[2]).not.toHaveProperty("path");
    expect(await f.prepare([one!])).toMatchObject({ receipts: [{ reused: true }] });
    fs.writeFileSync(result.receipts[1]!.path!, "different");
    expect(await f.prepare([two!])).toMatchObject({ receipts: [{ status: "failed" }] });
    expect(fs.readFileSync(result.receipts[1]!.path!, "utf8")).toBe("different");
    expect(f.files.map(file => f.d.uploads.getUpload(file.id)!.record.referenceScopes)).toEqual(initial);
    expect(mcpReceipt(f.inspected)).toMatchObject({ result_refs: f.inspected.result_refs, truncated: true });
    expect(mcpReceipt(result)?.receipts).toMatchObject([{ ref: one }, { ref: two }, { status: "view_only" }, { status: "failed" }]);
  });

  it("gives only selected accepted files to another Env, revoking stale downstream results", async () => {
    const f = await fixture(), refs = [f.refs[1]!];
    await expect(f.bind(refs)).rejects.toThrow(/先验收/);
    await f.accept();
    await f.bind(refs);
    const t = await f.ticket("D");
    expect(t.inputAttachmentIds).toBeUndefined();
    const files = await materializeExecutionInputs(f.d, t, ctx);
    expect(files).toMatchObject([{ id: refs[0], source: { member_id: "neon", task_id: "C" } }]);
    expect(files).toHaveLength(1);
    expect(f.env).toHaveBeenCalledWith("remote", t.scratchDir);
    expect(fs.readFileSync(files[0]!.path, "utf8")).toEqual(contents[1]);
    expect(f.d.uploads.getUpload(f.files[1]!.id)!.record.referenceScopes).not.toContain("ticket:D");
    await f.edit(st => { st.tickets.C!.latestReport!.summary = "revised"; });
    await expect(f.d.harness.commit(tx => isWorkerRelayOriginCurrent(tx, t), ctx)).resolves.toBe(false);
    await expect(materializeExecutionInputs(f.d, t, ctx)).rejects.toThrow(/需要复核/);
    expect(await f.prepare(refs)).toMatchObject({ receipts: [{ status: "failed" }] });
  });

  it("rejects raw paths, duplicate or wrong-scope references, offline devices, modified bytes and symlink escapes", async () => {
    const f = await fixture(), one = f.refs[0]!, two = f.refs[1]!;
    for (const inputs of [[], ["/tmp/file"], [f.files[0]!.id], [one, one]]) {
      await expect(f.action({ action: "prepare", inputs })).rejects.toThrow(/inputs/);
    }
    const target = useTempDir();
    fs.symlinkSync(target, path.join(f.parent.scratchDir!, "inputs"), "dir");
    expect(await f.prepare([one])).toMatchObject({ receipts: [{ status: "failed" }] });
    expect(fs.readdirSync(target)).toEqual([]);
    fs.unlinkSync(path.join(f.parent.scratchDir!, "inputs"));
    const loaded = f.d.uploads.getUpload(f.files[1]!.id)!;
    fs.writeFileSync(loaded.filePath, Buffer.alloc(loaded.record.size, 65));
    expect(await f.prepare([two])).toMatchObject({ receipts: [{ status: "failed" }] });
    f.offline();
    expect(await f.prepare([one])).toMatchObject({ receipts: [{ status: "failed", reason: expect.stringContaining("离线") }] });
  });

  it("never publishes a prefix if the ticket stops between chunks and cleans only its temporary transfer", async () => {
    const f = await fixture();
    const env = new NodeExecutionEnv({ cwd: f.parent.scratchDir! });
    const append = env.appendFile.bind(env);
    vi.spyOn(env, "appendFile").mockImplementationOnce(async (...args) => {
      const out = await append(...args);
      await f.edit(st => { st.tickets.P!.status = "stopped"; });
      return out;
    });
    f.env.mockReturnValueOnce(env);
    expect(await f.prepare([f.refs[0]!])).toMatchObject({ receipts: [{ status: "failed" }] });
    expect(env.appendFile).toHaveBeenCalledOnce();
    expect(fs.readdirSync(path.join(f.parent.scratchDir!, "inputs"))).toEqual([]);
  });

  it("transfers the explicit deliverable separately from summaries and binds the choice into dispatch identity", async () => {
    const f = await fixture();
    await f.edit(st => {
      const t = st.tickets.C!, r = t.executionRoute;
      if (r?.kind !== "assignment") throw Error("wrong route");
      t.latestReport!.deliverable = "approved answer";
      r.receipt!.key = workerRelayKey(t);
      t.verification = evaluateWorkVerification({ ticket: t, authorizationCurrent: true, now: 4 });
    });
    const report = await f.action({ action: "inspect", task_id: "C" }) as { result_refs: { field?: string; ref: string }[] };
    const selected = report.result_refs.find(i => i.field === "deliverable")!;
    const inputs = [selected.ref];
    expect(mcpReceipt(report)?.result_refs).toEqual(report.result_refs);
    await f.accept();
    f.d.dispatch.mockResolvedValue({ card: { id: "D", status: "running" } });
    const request = { action: "delegate", member_id: "astra", goal: "translate", inputs };
    await f.action(request);
    await f.action(request);
    await f.action({ ...request, inputs: [report.result_refs[0]!.ref] });
    const [a, b, c] = f.d.dispatch.mock.calls;
    expect(a![0].commandId).toBe(b![0].commandId);
    expect(a![0].commandId).not.toBe(c![0].commandId);
    expect(a![1].inputs).toEqual(inputs);
    expect(a![0].attachmentIds).toBeUndefined();
    await f.bind(inputs);
    const recipient = await f.ticket("D");
    fs.rmdirSync(recipient.scratchDir!);
    const [file] = await materializeExecutionInputs(f.d, recipient, ctx);
    expect(fs.readFileSync(file!.path, "utf8")).toEqual("approved answer");
  });

  it("retains the selected version across an owner wake, but not a changed intent or leaked scope", async () => {
    const f = await fixture();
    await f.accept();
    await f.bind([f.refs[0]!]);
    await f.edit(st => {
      st.tickets.P!.runEpoch++;
      for (const child of [st.tickets.C!, st.tickets.D!]) {
        if (child.executionRoute?.kind === "assignment") child.executionRoute.parentEpoch++;
      }
    });
    const recipient = await f.ticket("D");
    expect(await materializeExecutionInputs(f.d, recipient, ctx)).toHaveLength(1);
    f.d.uploads.bindAttachments([f.files[0]!], "conversation:988", "agent:" + (await f.ticket("C")).workerConversationId);
    await expect(materializeExecutionInputs(f.d, recipient, ctx)).rejects.toThrow(/复核/);
    await f.edit(st => { st.tickets.P!.executionRoute!.revision++; });
    await expect(f.d.harness.commit(tx => isWorkerRelayOriginCurrent(tx, recipient), ctx)).resolves.toBe(false);
  });

  it("previews an offline HTML input only with the original digest, without permitting resubmission as a draft", async () => {
    const f = await fixture(true);
    const { receipts: [page] } = await f.prepare([f.refs[3]!]);
    if (page?.status !== "prepared" || !page.relative_path) throw new Error("HTML input unavailable");
    const render = vi.fn(async () => ({ version: 1, views: [{ width: 1024, height: 640, contentWidth: 1024, pageErrors: 0, blocked: 0 }] }));
    const options = {
      ticket: f.parent, ctx, current: () => f.ticket("P"), protectedPaths: [], images: false,
      uploads: f.d.uploads, env: new NodeExecutionEnv({ cwd: f.parent.scratchDir! }),
      inputDigest: (ticket: TicketRecord, name: string) => preparedInputDigest(f.d, ticket, name, ctx),
      manager: { getEnvDescriptor: () => ({ id: f.parent.envId, online: true, capabilities: [ARTIFACT_PREVIEW_CAPABILITY] }),
        requestArtifactPreview: render } as never,
    };
    const args = { action: "preview", path: page.relative_path, root: "scratch" };
    expect(() => reportDraft(f.parent, page.path)).toThrow(/输入材料/);
    await previewTaskArtifact(options, args);
    expect(render).toHaveBeenCalledWith("local", expect.objectContaining({ html: "<h1>Report</h1>" }), undefined);
    fs.writeFileSync(page.path, "<h1>Changed</h1>");
    await expect(previewTaskArtifact(options, args)).rejects.toThrow(/已变化/);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("pages by returned UTF-16 range while obeying the serialized byte budget", async () => {
    const f = await fixture();
    const body = { action: "inspect", task_id: "C", asset_id: f.files[0]!.id, limit: 24000 };
    const page = await f.action(body, 1300) as { text: string; nextOffset: number; returnedLength: number };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1300);
    expect(page.nextOffset).toBe(page.returnedLength);
    expect(page.text.length).toBe(page.returnedLength);
    expect(page.text.length).toBeLessThan(1300);
    const more = await f.action({ ...body, offset: page.nextOffset }, 1024) as { text: string };
    expect(page.text + more.text).toEqual(contents[0]!.slice(0, page.text.length + more.text.length));
    expect(Buffer.byteLength(JSON.stringify(await f.action(body, Number.NaN)))).toBeLessThanOrEqual(8192);
  });
});
