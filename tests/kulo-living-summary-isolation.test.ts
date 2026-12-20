import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { LivingSummaryService } from "@kulo/hub";
import { EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY } from "@kulo/protocol";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

describe("LivingSummary isolation", () => {
  it("keeps actual Hub chat turns and fresh ACP session seeds in their personal or project scope", async () => {
    const { hub, localEnvRoot } = await createHubFixture({ enableLocalEnv: true, respond: () => textTurn("unused") });
    const env = makeEnvDescriptor({
      rootDir: localEnvRoot, capabilities: ["worker-isolation", "external-agents", EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY],
    });
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => id === env.id ? env : undefined);
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([env]);
    const seeds: string[] = [];
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req) => {
      if (req.operation !== "run" || !req.mainBrain) throw new Error("Unexpected ACP request");
      seeds.push(req.mainBrain.sessionSeed ?? "");
      return { type: "run", run: {
        id: req.requestId, kind: "hermes", taskId: req.taskId, runEpoch: req.runEpoch, state: "completed",
        sessionId: `new-${seeds.length}`, text: "Done", permissions: [], events: [], nextSequence: 1,
      } };
    });
    await hub.harness.commit(async tx => {
      const settings = await tx.doc(KuloSettingsDoc);
      settings.externalClients = {
        "hermes:local": {
          id: "hermes:local", kind: "hermes", envId: "local", executable: process.execPath,
          models: [{ id: "test", name: "Test", isDefault: true }], verifiedAt: 1, updatedAt: 1,
        },
      };
      settings.model.mainBrain = { provider: "acp:hermes", modelId: "test", thinkingLevel: "medium", posture: "federated_os", postureExplicit: true };
    }, BG);
    await hub._applyLiveSettings((await hub.harness.snapshot(KuloSettingsDoc, BG))!, BG);
    const memory = hub.memoryRuntime.builtinMemory;
    await memory.setEnabled(true, (await memory.getStateView()).revision);
    const a = await hub.projects.create({ name: "A", commandId: "project-a", deviceId: env.id, workspaceDir: useTempDir() });
    const b = await hub.projects.create({ name: "B", commandId: "project-b", deviceId: env.id, workspaceDir: useTempDir() });
    const summaries = hub._rt.capAssembly!.livingSummary;
    const scopes = [[undefined, "PersonalSentinel"], [a.id, "AlphaSentinel"], [b.id, "BetaSentinel"]] as const;
    for (const [projectId, marker] of scopes) {
      const topic = await hub.createTopic("Scoped task", BG, projectId);
      await hub.sendUserMessage(marker, { topicId: topic.id }, BG);
      await waitFor(async () => (await summaries.readForScope({ scope: "main", projectId }))?.includes(marker), 3000);
      expect(seeds.at(-1)).not.toMatch(/PersonalSentinel|AlphaSentinel|BetaSentinel/);
    }
    for (const [projectId, marker] of scopes) {
      const topic = await hub.createTopic("New topic", BG, projectId);
      await hub.sendUserMessage("Continue", { topicId: topic.id }, BG);
      await waitFor(async () => (await summaries.readForScope({ scope: "main", projectId }))?.includes("Continue"), 3000);
      const seed = seeds.at(-1);
      expect(seed).toContain(marker);
      for (const [, other] of scopes) if (marker !== other) expect(seed).not.toContain(other);
    }
    expect(await summaries.readForScope({ scope: "worker_project", projectId: b.id })).toContain("BetaSentinel");
    expect(await summaries.readForScope({ scope: "worker_ephemeral" })).toBeUndefined();
    const prior = await summaries.readProject(a.id);
    const health = await hub.createTopic("Private", BG, a.id);
    await hub.sendUserMessage("Heart rate 65 bpm", { topicId: health.id }, BG);
    await waitFor(async () => {
      const view = await hub.getTopicView(health.id);
      return !view.live.busy && view.messages.some(m => m.role === "assistant" && m.text === "Done");
    }, 3000);
    expect(await summaries.readProject(a.id)).toBe(prior);
  }, 15_000);

  it("keeps unverified legacy files intact and rebuilds only the current scope, including after restart", async () => {
    const stateDir = useTempDir();
    const oldGlobal = path.join(stateDir, "living-summary", "global.md");
    const oldProject = path.join(stateDir, "living-summary", "projects", "alpha.md");
    writeFile(oldGlobal, "- Legacy mixed Alpha and personal data");
    writeFile(oldProject, "- Legacy mixed project data");
    const ambientSummarize = vi.fn(async () => undefined);
    const svc = new LivingSummaryService({ stateDir, ambientSummarize });
    expect(await svc.readGlobal()).toBe("");
    expect(await svc.readProject("alpha")).toBe("");
    await svc.updateFromTurn({ projectId: "alpha", userText: "Alpha-only milestone", assistantText: "Done" });
    await svc.updateFromTurn({ userText: "[KULO_WORKER_RELAY] Alpha-only milestone", assistantText: "A worker reported progress." });
    await svc.updateFromTurn({ userText: "Continue\n[KULO_WORKER_RELAY] Alpha-only milestone", assistantText: "Mixed input." });
    expect(await svc.readGlobal()).toBe("");
    await svc.updateFromTurn({ userText: "Personal-only preference", assistantText: "Noted" });
    expect(ambientSummarize).toHaveBeenCalledTimes(2);
    expect(ambientSummarize).toHaveBeenNthCalledWith(1, expect.objectContaining({ scope: "project", projectId: "alpha", existing: "" }));
    expect(ambientSummarize).toHaveBeenNthCalledWith(2, expect.objectContaining({ scope: "global", existing: "" }));

    const reopened = new LivingSummaryService({ stateDir });
    const personal = await reopened.readForScope({ scope: "main" });
    const alpha = await reopened.readForScope({ scope: "main", projectId: "alpha" });
    expect(personal).toContain("Personal-only");
    expect(personal).not.toMatch(/Alpha|Legacy/);
    expect(alpha).toContain("Alpha-only");
    expect(alpha).not.toMatch(/Personal|Legacy/);
    expect(await reopened.readForScope({ scope: "worker_project", projectId: "alpha" })).toBe(alpha);
    expect(await reopened.readForScope({ scope: "worker_project", projectId: "beta" })).toBeUndefined();
    expect(await reopened.readForScope({ scope: "main", projectId: "beta" })).toBeUndefined();
    expect(await reopened.readForScope({ scope: "worker_ephemeral" })).toBeUndefined();
    expect(await reopened.readForScope({ scope: "worker_ephemeral", projectId: "alpha" })).toBeUndefined();
    expect(await reopened.readForScope({ scope: "worker_project" })).toBeUndefined();
    expect(await reopened.readForScope({ scope: "main", projectId: " " })).toBeUndefined();
    expect(fs.readFileSync(oldGlobal, "utf8")).toBe("- Legacy mixed Alpha and personal data");
    expect(fs.readFileSync(oldProject, "utf8")).toBe("- Legacy mixed project data");
  });

  it("does not alias legacy slugs, case variants, or an invalid project with a personal scope", async () => {
    const stateDir = useTempDir();
    const svc = new LivingSummaryService({ stateDir });
    const unsafe = "a/b";
    const alias = `a_b-${createHash("sha256").update(unsafe).digest("hex").slice(0, 12)}`;
    for (const projectId of [unsafe, alias, "Alpha", "alpha"]) {
      await svc.updateFromTurn({ projectId, userText: `Unique milestone for ${projectId}`, assistantText: "Done" });
      const content = await svc.readProject(projectId);
      expect(content).toContain(`Unique milestone for ${projectId}`);
      expect(content?.match(/Unique milestone/g)).toHaveLength(1);
    }
    await svc.updateFromTurn({ projectId: " ", userText: "Invalid scope", assistantText: "Done" });
    expect(await svc.readGlobal()).toBe("");
  });

  it("applies forget requests before summarization and rechecks them when the result arrives", async () => {
    const stateDir = useTempDir();
    const terms = [{ term: "AlreadyForgotten", normalized: "alreadyforgotten", addedAt: 1 }];
    const getForgottenTerms = async () => [...terms];
    const ambientSummarize = vi.fn(async () => {
      terms.push({ term: "ForgottenDuringWork", normalized: "forgottenduringwork", addedAt: 2 });
      return "# ForgottenDuringWork\n- ForgottenDuringWork\n- Allowed line";
    });
    const svc = new LivingSummaryService({ stateDir, getForgottenTerms, ambientSummarize });
    await svc.updateFromTurn({ userText: "AlreadyForgotten", assistantText: "Correlated detail" });
    expect(ambientSummarize).not.toHaveBeenCalled();
    await svc.updateFromTurn({ userText: "Allowed line", assistantText: "Ok" });
    const reader = new LivingSummaryService({ stateDir });
    expect(await reader.readGlobal()).not.toContain("ForgottenDuringWork");
    expect(await reader.readGlobal()).toContain("Allowed line");
    const unavailable = new LivingSummaryService({ stateDir, getForgottenTerms: async () => { throw new Error("offline"); } });
    await expect(unavailable.readGlobal()).rejects.toThrow("offline");
  });

  it("serializes direct appends with automatic updates and never revives cleared or disabled summaries", async () => {
    const stateDir = useTempDir();
    let epoch: number | undefined = 0;
    let clearDuringTurn = false;
    const svc = new LivingSummaryService({
      stateDir, getClearEpoch: () => epoch,
      ambientSummarize: async () => {
        if (clearDuringTurn) epoch = 1;
        return undefined;
      },
    });
    const project = { scope: "worker_project" as const, projectId: "alpha" };
    await Promise.all([
      svc.updateFromTurn({ projectId: "alpha", userText: "Automatic milestone", assistantText: "Done" }),
      svc.writeForScope({ ...project, action: "append", summary: "Worker progress" }),
    ]);
    const before = await svc.readForScope(project);
    expect(before).toContain("Automatic milestone");
    expect(before).toContain("Worker progress");
    expect(await svc.writeForScope({ scope: "worker_ephemeral", projectId: "alpha", action: "update", summary: "Sneak" })).toBeUndefined();
    expect(await svc.writeForScope({ scope: "worker_project", action: "append", summary: "Sneak" })).toBeUndefined();
    expect(await svc.readForScope(project)).toBe(before);
    expect(await svc.readGlobal()).toBe("");

    clearDuringTurn = true;
    await Promise.all([
      svc.updateFromTurn({ userText: "Stale turn", assistantText: "Done" }),
      svc.writeForScope({ ...project, action: "append", summary: "Stale queued write" }),
    ]);
    expect(await svc.readForScope(project)).toBeUndefined();
    expect(await svc.readGlobal()).toBe("");
    expect(await new LivingSummaryService({ stateDir }).readGlobal()).toBe("");
    await svc.writeForScope({ ...project, action: "append", summary: "Fresh write" });
    const fresh = await svc.readForScope(project);
    expect(fresh).toContain("Fresh write");
    expect(fresh).not.toMatch(/Stale|Automatic|Worker progress/);
    epoch = undefined;
    expect(await svc.readForScope(project)).toBeUndefined();
    expect(await svc.writeForScope({ ...project, action: "append", summary: "Disabled" })).toBeUndefined();
    epoch = 1;
    expect(await svc.readForScope(project)).toBe(fresh);
  });

  it("rechecks the project grant before processing a queued turn and after local summarization", async () => {
    const stateDir = useTempDir();
    let granted = true;
    const assertAccess = async () => { if (!granted) throw new Error("revoked"); };
    const ambientSummarize = vi.fn(async () => {
      granted = false;
      return "- No longer authorized";
    });
    const svc = new LivingSummaryService({ stateDir, ambientSummarize });
    const input = { projectId: "alpha", userText: "Milestone", assistantText: "Noted", assertAccess };
    const results = await Promise.allSettled([
      svc.updateFromTurn(input),
      svc.updateFromTurn(input),
      svc.writeForScope({ scope: "worker_project", projectId: "alpha", action: "append", summary: "Late append" }, assertAccess),
    ]);
    for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { message: "revoked" } });
    expect(ambientSummarize).toHaveBeenCalledTimes(1);
    expect(await svc.readProject("alpha")).toBe("");
    expect(await svc.readGlobal()).toBe("");
  });

  it("rejects symlink and hard-link aliases on both manual and automatic paths", async () => {
    const stateDir = useTempDir();
    const source = path.join(stateDir, "living-summary", "global.md");
    const current = path.join(stateDir, "living-summary-v2", "global.md");
    writeFile(source, "- Untouched legacy content");
    fs.mkdirSync(path.dirname(current));
    const svc = new LivingSummaryService({ stateDir });
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(source, current);
      await expect(svc.readGlobal()).rejects.toThrow("Unsafe living summary");
      await expect(svc.writeForScope({ scope: "main", action: "update", summary: "Attempt" })).rejects.toThrow("Unsafe living summary");
      await expect(svc.updateFromTurn({ userText: "Attempt", assistantText: "Done" })).rejects.toThrow("Unsafe living summary");
      fs.unlinkSync(current);
      expect(fs.readFileSync(source, "utf8")).toBe("- Untouched legacy content");
    }
  });
});
