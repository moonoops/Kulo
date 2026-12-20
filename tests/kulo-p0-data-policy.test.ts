import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ProjectRecord } from "@kulo/protocol";
import { hasValidProjectGrant, resolveMainBrainScope } from "../packages/hub/src/main-brain-scope.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { isWorkerProjectGrantCurrent } from "../packages/hub/src/worker-project-scope.js";
import { createHubFixture } from "./helpers/hub-harness.js";

const deny = { code: "project_data_policy_unsupported" };
const strict = { commandId: "strict-request", deviceId: "local", name: "confidential-name", workspaceDir: "/private/synthetic", dataPolicy: "device_only" } as const;
const stored: ProjectRecord = { id: "strict", ...strict, notes: "not-for-sync", createdAt: 1, updatedAt: 2, directoryId: "dir", grantRevision: 1, revision: 1 };
afterEach(() => vi.restoreAllMocks());

describe("device-only data policy", () => {
  it("never grants, browses, or stores even a command receipt for an unsupported policy", async () => {
    const { hub, api } = await createHubFixture({ http: true });
    const before = await hub.harness.snapshot(KuloProjectsDoc, BG);
    const list = vi.spyOn(hub.envManager, "listProjectDirectories");
    const grant = vi.spyOn(hub.envManager, "authorizeProjectDirectory");
    await expect(hub.projects.create(strict)).rejects.toMatchObject(deny);
    await expect(hub.projects.patch("id", strict)).rejects.toMatchObject(deny);
    for (const policy of ["device_only", "unknown", null]) {
      const res = await api!.post("/api/projects", { ...strict, dataPolicy: policy });
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.data)).not.toContain(strict.workspaceDir);
    }
    expect((await api!.get("/api/projects/directories?deviceId=local&dataPolicy=device_only")).status).toBe(409);
    expect((await api!.patch("/api/projects/id", { dataPolicy: "device_only" })).status).toBe(409);
    expect(list).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    expect(await hub.harness.snapshot(KuloProjectsDoc, BG)).toEqual(before);
  });

  it("blocks a future strict record even with a cached conversation, a matching grant and a local Env", async () => {
    const { hub, close, stateDir, scripted } = await createHubFixture({ enableLocalEnv: true });
    const topic = await hub.createTopic("do-not-display");
    await hub.getTopicView(topic.id);
    await hub.harness.commit(async (tx) => {
      (await tx.doc(KuloProjectsDoc)).projects.strict = stored;
      (await tx.doc(KuloStateDoc)).topics![topic.id]!.projectId = stored.id;
      expect(await isWorkerProjectGrantCurrent(tx, {
        id: "T1", envId: "local", projectId: stored.id, workspaceDir: stored.workspaceDir, grantRevision: 1, directoryId: "dir",
      } as never)).toBe(false);
    }, BG);
    expect(hasValidProjectGrant(stored)).toBe(false);
    expect(() => resolveMainBrainScope({ projectId: stored.id }, topic.conversationId, [
      { ...stored, availability: "ready", deviceName: "local" },
    ])).toThrow("已暂停");
    expect((await hub.listTopics()).some((t) => t.id === topic.id)).toBe(false);
    expect(await hub.projects.list()).toEqual([expect.objectContaining({ dataPolicy: "device_only", availability: "unavailable", notes: "", workspaceDir: "" })]);
    await expect(hub.getTopicView(topic.id)).rejects.toMatchObject(deny);
    await expect(hub.projects.moveTopic(topic.id, null)).rejects.toMatchObject(deny);
    await expect(hub.projects.searchHistory(stored.id, "text")).rejects.toMatchObject(deny);
    await expect(hub.projects.ensureAuthorized(stored.id)).rejects.toMatchObject(deny);
    await expect(hub.sendUserMessage("not-sent", { topicId: topic.id }, BG)).rejects.toMatchObject(deny);
    expect(scripted?.calls).toHaveLength(0);
    await close();
    await expect(createHubFixture({ config: { stateDir } })).rejects.toMatchObject(deny);
  });
});
