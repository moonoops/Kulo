import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { TicketRecord } from "@kulo/protocol";
import { HubRuntime } from "../packages/hub/src/core/hub-runtime.js";
import { matchesMediaDelivery } from "../packages/hub/src/ticket-media-wait.js";
import { KuloMediaJobsDoc } from "../packages/hub/src/media-jobs.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture, seedKuloTicket, textTurn, waitForTicketStatus } from "./helpers/hub-harness.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { TINY_PNG_B64, useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

async function twoJobs() {
  let posts = 0, unauthorized = false;
  const result = () => ({ body: { status: "completed", images: [{ b64: TINY_PNG_B64 }] } });
  const server = await createMockHttpServer({
    "POST /v1/jobs": () => ({ body: { id: "rem-" + ++posts, status: "running" } }),
    "GET /v1/jobs/rem-1": result,
    "GET /v1/jobs/rem-2": () => unauthorized ? { status: 401, body: { error: "auth" } } : result(),
  });
  const fx = await createHubFixture({ enableLocalEnv: true, orchestrator: () => textTurn("收到进度。") });
  const { hub } = fx;
  const cap = await hub.capabilities.configure({
    commandId: "cw", name: "Image", adapter: "custom-image", baseUrl: server.url + "/v1",
    modelId: "async-1", allowTaskGeneration: true, imageProfile: { formats: ["png"], supportsEdit: false, maxReferences: 0 },
    customAdapter: {
      auth: { type: "none" }, generate: { path: "jobs", body: { prompt: "{{prompt}}" } },
      response: { imagesPath: "images", base64Path: "b64" },
      poll: { path: "jobs/{{jobId}}", idPath: "id", statusPath: "status", completeValues: ["completed"], failedValues: ["failed"], intervalMs: 60_000 },
    },
  });
  const prompts: string[] = [], ids: string[] = [];
  installMockExternalWorker(hub, { onRun: async x => {
    prompts.push(x.req.prompt);
    if (prompts.length === 1) {
      const t = (await hub.inspectTicketDetail(x.req.taskId)).ticket;
      const source = await hub.mediaSource(t.workerConversationId!);
      for (const operationId of ["one", "two"]) {
        const job = await hub.mediaJobs.create({ operationId, capabilityId: cap.id, kind: "image", prompt: operationId, source });
        ids.push(job.id);
        await hub.mediaJobs.drain();
      }
      await hub.harness.commit(async tx => {
        const ticket = (await tx.doc(KuloStateDoc)).tickets[t.id]!;
        ticket.waiting = { reason: "external", detail: "legacy", since: Date.now(), externalJobIds: [...ids] };
        ticket.resumePrompt = "original follow-up";
      }, BG);
    } else {
      await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "ok" });
    }
    x.finish("completed");
  } });
  const memberId = (await saveFixtureMember(hub, "Developer")).id;
  const { id } = await hub.dispatchTicket({ commandId: "media-wait", title: "生成", goal: "生图", scope: "任务", memberId });
  await waitForTicketStatus(hub, id, "waiting");
  const current = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[id]!;
  const poll = async (...indexes: number[]) => {
    await Promise.all(indexes.map(index => hub.mediaJobs.resume(ids[index]!)));
    await hub.mediaJobs.drain();
  };
  const expectOnce = async () => {
    await waitForTicketStatus(hub, id, "ready");
    expect([prompts.length, posts]).toEqual([2, 2]);
    expect(prompts[1]).toContain("original follow-up");
    for (const jobId of ids) {
      const job = await hub.mediaJobs.get(jobId);
      expect(prompts[1]!.split(jobId)).toHaveLength(2);
      if (job.status === "completed") expect(prompts[1]).toContain(job.assets[0]!.id);
    }
  };
  return { fx, hub, id, ids, prompts, current, poll, expectOnce, setAuth: (allowed: boolean) => { unauthorized = !allowed; } };
}

describe("legacy media waits", () => {
  it("keeps an authorization wait when a sibling completes and resumes once after authorization", async () => {
    const f = await twoJobs();
    f.setAuth(false);
    await f.poll(1);
    expect((await f.current()).waiting?.reason).toBe("user");
    await f.poll(0);
    expect((await f.hub.mediaJobs.get(f.ids[1]!)).status).toBe("needs_user");
    expect(await f.current()).toMatchObject({ status: "waiting", waiting: { reason: "user", externalJobIds: [f.ids[1]] } });
    expect(f.prompts).toHaveLength(1);
    f.setAuth(true);
    await f.poll(1);
    await f.expectOnce();
  });

  it.each([0, 1])("holds a running sibling and deduplicates completion for job %i", async first => {
    const f = await twoJobs();
    await f.poll(first);
    const job = await f.hub.mediaJobs.get(f.ids[first]!);
    await f.hub._rt.mediaDelivery.onMediaCompleted(job);
    await f.hub._rt.ticketReconciler.queueWaitReconcile();
    const t = await f.current();
    expect(t.status).toBe("waiting");
    expect(t.wakePending).toBeFalsy();
    expect(t.waiting?.externalJobIds).toEqual([f.ids[1 - first]]);
    expect(t.resumeAttachmentIds).toEqual([job.assets[0]!.id]);
    await f.poll(1 - first);
    await f.expectOnce();
  });

  it("reconciles concurrent completions and wakes only once", async () => {
    const f = await twoJobs();
    await f.poll(1, 0);
    await f.expectOnce();
  });
});

it("reopens a partial media wait and ignores stale wake signals until reconciliation", async () => {
  const f = await twoJobs();
  await f.poll(0);
  const done = await f.hub.mediaJobs.get(f.ids[0]!);
  const before = await f.current();
  const { stateDir, identityDir, localEnvRoot } = f.fx;
  await f.fx.close();
  const reopened = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot }, enableLocalEnv: true,
    orchestrator: () => textTurn("收到进度。") });
  const { hub } = reopened;
  const replay = async () => {
    await hub._rt.ticketReconciler.queueWaitReconcile();
    return (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[f.id]!;
  };
  const restored = await replay();
  expect(restored.status).toBe("waiting");
  expect(restored.resumeAttachmentIds).toEqual([done.assets[0]!.id]);
  expect(restored.resumePrompt).toBe(before.resumePrompt);
  expect(restored.waiting?.externalJobIds).toEqual([f.ids[1]]);
  await hub.harness.commit(async tx => {
    const t = (await tx.doc(KuloStateDoc)).tickets[f.id]!;
    t.wakePending = true;
    const job = (await tx.doc(KuloMediaJobsDoc)).jobs[f.ids[1]!]!;
    job.status = "needs_reconciliation";
    job.error = "verify original receipt";
  }, BG);
  await hub._rt.ticketReconciler.resumeWaitingTicket(f.id, BG);
  const held = await replay();
  expect(held.status).toBe("waiting");
  expect(held.wakePending).toBeFalsy();
  expect(held.waiting?.reason).toBe("user");
  expect(held.waiting?.detail).toContain("verify original receipt");
  expect((await replay()).latestReport).toEqual(held.latestReport);
});

it("keeps waiting for successful delivery and survives a failed dispatch handoff", async () => {
  const f = await twoJobs();
  const reconciler = f.hub._rt.ticketReconciler;
  const stage = vi.spyOn(f.hub._rt.mediaDelivery, "stageWorkerArtifact").mockRejectedValueOnce(new Error("transient"));
  await f.poll(0);
  const original = await f.hub.mediaJobs.get(f.ids[0]!);
  expect(original.deliveredAt).toBeUndefined();
  await reconciler.queueWaitReconcile();
  expect((await f.current()).waiting?.externalJobIds).toEqual(f.ids);
  stage.mockRestore();
  await f.hub._rt.mediaDelivery.onMediaCompleted(original);
  expect((await f.current()).waiting?.externalJobIds).toEqual([f.ids[1]]);
  vi.spyOn(reconciler, "queueWaitReconcile").mockRejectedValueOnce(new Error("queue unavailable"));
  await f.poll(1);
  expect((await f.current()).status).toBe("waiting");
  const retry = await f.hub.mediaJobs.get(f.ids[1]!);
  expect(retry.deliveredAt).toBeUndefined();
  await f.hub._rt.mediaDelivery.onMediaCompleted(retry);
  await f.expectOnce();
});

it.each(["grant", "source"])("aborts actual attachment materialization if %s changes between chunks", async change => {
  const { hub } = await createHubFixture({ enableLocalEnv: true, orchestrator: () => textTurn("ok") });
  const scratchDir = useTempDir("kulo-materialize-");
  const envId = hub.envManager.localEnvId;
  const project = await hub.projects.create({ commandId: "project", name: "assets", deviceId: envId, workspaceDir: useTempDir("kulo-project-") }, BG);
  const file = hub.uploads.saveUpload({ name: "input.txt", mimeType: "text/plain", bytes: Buffer.alloc(1_200_000, "a") });
  const upload = hub.uploads.getUpload(file.id)!;
  const id = "T-MATERIALIZE";
  await seedKuloTicket(hub, envId, id, { status: "running", scratchDir, projectId: project.id, directoryId: project.directoryId,
    workspaceDir: project.workspaceDir, grantRevision: project.grantRevision, inputAttachmentIds: [file.id] });
  const ticket: Readonly<TicketRecord> = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[id]!;
  const env = new NodeExecutionEnv({ cwd: scratchDir });
  vi.spyOn(hub.envManager, "createExecutionEnv").mockReturnValue(env);
  const append = env.appendFile.bind(env);
  const writes = vi.spyOn(env, "appendFile").mockImplementationOnce(async (...args) => {
    const res = await append(...args);
    if (change === "grant") {
      await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects[project.id]!.grantRevision++; }, BG);
    } else {
      fs.writeFileSync(upload.filePath, Buffer.alloc(upload.record.size, "b"));
    }
    return res;
  });
  const transfer = hub._rt.externalRuntime.materializeAttachments(ticket, [file.id], BG);
  if (change === "grant") await expect(transfer).rejects.toThrow("目录授权已变更");
  else await expect(transfer).rejects.toMatchObject({ code: "execution_source_changed" });
  expect(writes).toHaveBeenCalled();
  expect(fs.existsSync(path.join(scratchDir, "inputs", "01-input.txt"))).toBe(false);
});

it("defers a recovered media wake until startup finishes recovery, including prior attachments", async () => {
  const f = await twoJobs();
  await f.poll(0);
  const { stateDir, identityDir, localEnvRoot } = f.fx;
  const job = await f.hub.mediaJobs.get(f.ids[0]!);
  await f.hub.mediaJobs.close();
  await f.hub.harness.commit(async tx => {
    const pending = (await tx.doc(KuloMediaJobsDoc)).jobs[f.ids[1]!]!;
    pending.status = "stopped";
  }, BG);
  await f.fx.close();
  const recovering: boolean[] = [];
  const prompts: string[] = [];
  const steer = HubRuntime.prototype.steerTicket;
  vi.spyOn(HubRuntime.prototype, "steerTicket").mockImplementation(function(this: HubRuntime, ...args) {
    if (args[0].ticketId === f.id) recovering.push(this._rt.recovering);
    return steer.apply(this, args);
  });
  installMockExternalWorker({ onRun: async x => {
    prompts.push(x.req.prompt);
    x.emitText("完成");
    x.finish("completed");
  } });
  const { hub } = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot }, enableLocalEnv: true,
    orchestrator: () => textTurn("收到进度。") });
  await waitForTicketStatus(hub, f.id, "ready");
  expect(recovering.length).toBeGreaterThan(0);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(job.assets[0]!.id);
  expect(prompts[0]).toContain(f.ids[1]);
});

it("matchesMediaDelivery enforces non-empty exact identifier boundaries on pending resumePrompt wakes", () => {
  const ticket = {
    waiting: { reason: "external" as const, detail: "wait", since: 1, externalJobIds: [] },
    wakePending: true,
    resumePrompt: "Media job mj-10 completed with asset(s): a1.",
  } as unknown as TicketRecord;
  expect(matchesMediaDelivery(ticket, "mj-10")).toBe(true);
  expect(matchesMediaDelivery(ticket, "mj-2")).toBe(false);
  expect(matchesMediaDelivery(ticket, "mj-1")).toBe(false);
  expect(matchesMediaDelivery(ticket, "10")).toBe(false);
  expect(matchesMediaDelivery(ticket, "")).toBe(false);
  expect(matchesMediaDelivery(ticket, "   ")).toBe(false);
});
