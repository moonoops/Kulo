import { describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { makeTopic } from "../../../test/helpers/fixtures";
import { authorizeDirectories, currentDirectory, directoryKey, directoryTrail, linkedDirectory, pickDirectory } from "./topic-directories";
import { changeMembership } from "./topic-editor";
import { mergeSavedTopic, topicTree } from "./topic-tree";

const topic = (id: string, patch: Partial<P.TopicSummary> = {}) => makeTopic({ id, title: id, ...patch });
const item = (id: string, parentId: string, patch: Partial<P.TopicSummary> = {}) =>
  topic(id, { collaboration: { kind: "item", parentId, revision: 1, members: ["kulo"] }, ...patch });

describe("workspace topics and items", () => {
  it("keeps items under their owner, pins within siblings and filters hidden scopes", () => {
    const all = [
      item("ordinary", "first"), item("top", "first", { pinned: true }),
      topic("first"), item("lonely", "missing"), topic("second", { pinned: true }),
      topic("project", { projectId: "project" }), topic("master", { master: true }),
      item("archived", "first", { archived: true }), item("deleted", "first", { deletedAt: 1 }),
      topic("direct", { collaboration: { kind: "direct", members: ["coder"], revision: 1 } }),
    ];
    const ids = (q = "", collapsed: string[] = []) => topicTree(all, q, new Set(collapsed)).map((row) => row.topic.id);
    expect(ids()).toEqual(["second", "first", "top", "ordinary"]);
    expect(ids("", ["first"])).toEqual(["second", "first"]);
    expect(ids("ordinary", ["first"])).toEqual(["first", "ordinary"]);
    expect(ids("direct")).toEqual([]);
  });

  it("clears a removed admin and keeps member order and previous drafts intact", () => {
    const draft = { title: "Work", members: ["a", "b"], adminId: "b", note: "", directories: [] };
    expect(changeMembership(draft, "a")).toMatchObject({ members: ["b"], adminId: "b" });
    expect(changeMembership(draft, "b")).toMatchObject({ members: ["a"], adminId: undefined });
    expect(changeMembership(draft, "c")).toMatchObject({ members: ["a", "b", "c"], adminId: "b" });
    expect(draft.members).toEqual(["a", "b"]);
  });

  it("does not let an older HTTP response undo a live completion or deleted topic", () => {
    const old = item("x", "parent", { updatedAt: 1 });
    const done = { ...old, collaboration: { ...old.collaboration!, revision: 2, done: true } };
    expect(mergeSavedTopic([old], done)).toEqual([done]);
    expect(mergeSavedTopic([done], old)).toEqual([done]);
    const deleted = { ...old, deletedAt: 2 };
    expect(mergeSavedTopic([deleted], done)).toEqual([deleted]);
    expect(mergeSavedTopic([], old)).toEqual([]);
    expect(mergeSavedTopic([old], topic("new"), true).map((x) => x.id)).toEqual(["new", "x"]);
  });
});

const dev = { id: "a", name: "Mac", online: true, rootDir: "/home" };
const project: P.ProjectView = {
  id: "prj", deviceId: dev.id, deviceName: dev.name, name: "Work",
  workspaceDir: "/home/user/work", directoryId: "dir", grantRevision: 3, revision: 7,
  notes: "", createdAt: 0, updatedAt: 0, availability: "ready",
};
const ref = { projectId: "prj", grantRevision: 3 };

describe("topic folder access", () => {
  it("recognizes existing grants by device and path, including Windows separators", () => {
    expect(directoryKey("pc", "C:\\Work\\Docs")).toEqual(directoryKey("pc", "c:/work/docs"));
    expect(directoryKey("pc", "/Work")).not.toEqual(directoryKey("pc", "/work"));
    expect(directoryTrail("/home/user/work/docs", "/home/user").map((x) => x.path))
      .toEqual(["/home/user", "/home/user/work", "/home/user/work/docs"]);
    expect(directoryTrail("C:\\work\\team").map((x) => x.path)).toEqual(["C:\\", "C:\\work", "C:\\work\\team"]);
    expect(pickDirectory(dev, project.workspaceDir, [project]).grant).toEqual(ref);
    expect(pickDirectory({ ...dev, id: "b" }, project.workspaceDir, [project]).grant).toBeUndefined();
    expect(() => pickDirectory(dev, project.workspaceDir, [{ ...project, dataPolicy: "device_only" }])).toThrow();
    expect(() => pickDirectory(dev, project.workspaceDir, [{ ...project, availability: "unavailable" }])).toThrow();
  });

  it("treats revoked or rebound grants as unavailable and checks these before asking for new access", async () => {
    const entry = linkedDirectory(ref, [project]);
    const replacement = { ...project, workspaceDir: "/new", grantRevision: 4 };
    expect(currentDirectory(entry, [replacement])).toBeUndefined();
    expect(currentDirectory(entry, [{ ...project, deletedAt: 1 }])).toBeUndefined();
    expect(linkedDirectory(ref, [replacement]).path).toBe("");
    const create = vi.fn();
    await expect(authorizeDirectories([pickDirectory(dev, "/new/folder", []), entry], [replacement], create, vi.fn())).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });

  it("reuses successful project grants on partial failure and retries uncertain operations idempotently", async () => {
    const first = pickDirectory(dev, project.workspaceDir, []);
    const second = pickDirectory(dev, "/home/user/more", []);
    const ready = { ...project, id: "p2", workspaceDir: second.path };
    const create = vi.fn()
      .mockResolvedValueOnce({ project })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ project: ready });
    const accept = vi.fn();
    await expect(authorizeDirectories([first, second], [], create, accept)).rejects.toThrow("offline");
    expect(accept).toHaveBeenCalledExactlyOnceWith(first, project);
    const retry = await authorizeDirectories([linkedDirectory(ref, [project]), second], [project], create, accept);
    expect(retry).toEqual([ref, { projectId: "p2", grantRevision: 3 }]);
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[2]);
    expect(create.mock.calls[2]![0]).toMatchObject({ deviceId: dev.id, commandId: second.commandId, createDirectory: false });
  });
});
