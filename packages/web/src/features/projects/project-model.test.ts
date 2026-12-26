import type { ProjectView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { kuloRest } from "../../kulo-api";
import { projectDevices, projectDirectoryBasename } from "./project-model";

afterEach(() => { vi.unstubAllGlobals(); });

describe("topic directory devices and REST helpers", () => {
  it("orders devices and excludes watches", () => {
    const watch = { id: "watch", name: "Watch", status: "online", deviceKind: "watchos", rootDir: "" } as const;
    expect(projectDevices([], [{ deviceId: "watch", deviceName: "Watch", availability: "ready" } as ProjectView], [watch])).toEqual([]);
    expect(projectDevices([], [], [
      { id: "local", name: "Macmini.local", status: "online", rootDir: "/h" },
      { id: "studio", name: "Studio", status: "offline", rootDir: "/s" },
      { id: "macbook", name: "Laptop", status: "online", rootDir: "/m" },
    ], "macbook").map((d) => d.id)).toEqual(["macbook", "local", "studio"]);
  });

  it("handles Windows, macOS and invalid directory names", () => {
    expect(projectDirectoryBasename("/Users/alice/projects/demo/")).toBe("demo");
    expect(projectDirectoryBasename("C:\\Projects\\Kulo\\")).toBe("Kulo");
    for (const bad of ["", "/", "C:\\", "\\\\nas\\share", "/a/..", "/a/bad\nname"]) expect(projectDirectoryBasename(bad)).toBe("");
    expect(projectDirectoryBasename(`/projects/${"a".repeat(119)}😀`)).toBe("a".repeat(119));
  });

  it("sends structured project/topic REST requests", async () => {
    const req = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ project: { id: "p" }, deleted: "p", id: "t", entries: [] }))));
    vi.stubGlobal("fetch", req);
    await kuloRest.createProject({ commandId: "c1", name: "Kulo", deviceId: "laptop", workspaceDir: "C:\\Kulo", createDirectory: true });
    await kuloRest.listProjectDirectories("remote", "C:\\项目 & 文件");
    await kuloRest.reauthorizeProject("p / 1", { revision: 3, deviceId: "remote", workspaceDir: "/work" });
    await kuloRest.createTopic("首条", "project-1", { draft: true });
    expect(req.mock.calls[0]![0]).toBe("/api/projects");
    expect(new URL(req.mock.calls[1]![0],
      "http://kulo.invalid").searchParams.get("path")).toBe("C:\\项目 & 文件");
    expect(req.mock.calls[2]![0]).toBe("/api/projects/p%20%2F%201/reauthorize");
    expect(JSON.parse(req.mock.calls[2]![1].body)).toEqual({ revision: 3, deviceId: "remote", workspaceDir: "/work" });
    expect(JSON.parse(req.mock.calls[3]![1].body)).toEqual({ title: "首条", projectId: "project-1", draft: true });
  });
});
