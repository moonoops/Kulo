import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Disclosure, Dropdown, Modal, Select } from "@heroui/react";
import type { EnvNodeDescriptor, ProjectDirectoryListing, ProjectView, TicketCardView, TopicSummary } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { kuloRest } from "../../kulo-api";
import { KuloTaskProjection, scopeTickets, TaskStatus, ticketWaitLabel } from "../../kulo-tasks";
import { TopicRow } from "../topics/topic-row";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { CreateProjectDialog, ProjectDirectoryBrowser } from "./create-project-dialog";
import { ALL_PROJECT_DEVICES, initialProjectDevice, joinProjectDirectory, ordinaryTopics, projectDevices,
  projectDirectoryBasename, projectTickets, unfinishedTicket, } from "./project-model";
import { ProjectsSidebar } from "./projects-sidebar";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const project: ProjectView = {
  id: "project-1", name: "Kulo", deviceId: "remote", deviceName: "工作站", workspaceDir: "/projects/Kulo",
  directoryId: "directory-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1, availability: "offline",
};
const projectTopic = makeTopic({ id: "conversation", title: "项目讨论", projectId: project.id, conversationId: 2 });

const renderSidebar = (projects = [project], topics = [projectTopic],
  patch: Partial<ComponentProps<typeof ProjectsSidebar>> = {}) => renderToStaticMarkup(<ProjectsSidebar
      projects={projects} topics={topics} creating={false} onCreatingChange={() => {}} selectedProjectId={projects[0]?.id}
      onSelectedProjectChange={() => {}}
      query=""
      onQueryChange={() => {}}
      tickets={[]}
      envs={[]}
      connected={false}
      activeTopicId="conversation"
      onCreateTopic={async () => {}}
      onSelectTopic={() => {}}
      onPatchTopic={async () => {}}
      onRequestDeleteTopic={() => {}}
      onProjectsChange={() => {}}
      onTopicsChange={() => {}}
      onManageDevices={() => {}}
      {...patch}
    />,
  );

describe("ProjectsSidebar, CreateProjectDialog, and ProjectDirectoryBrowser SSR", () => {
  it("shows only the reason for pausing a device-only project without exposing topic or directory details", () => {
    const html = renderSidebar([{ ...project, dataPolicy: "device_only", availability: "ready" }]);
    expect(html).toContain("已暂停");
    expect(html).toContain("资料");
    for (const text of [project.workspaceDir, projectTopic.title, "项目操作", "新建会话"]) expect(html).not.toContain(text);
  });
  it("renders empty/no-match copy, scoped failures, offline projects, and hides dot directories",
    () => {
    expect(renderSidebar([], [])).toMatch(/<div class="[^"]*\btext-sm\b[^"]*">[^]*?<span>暂无项目<\/span><\/div>/);
    expect(renderSidebar([project], [projectTopic], { query: "不存在" })).toMatch(/<div class="[^"]*\btext-sm\b[^"]*">[^]*?<span>没有匹配的项目<\/span><\/div>/);

    const tk = makeTicket({ id: "failed", status: "failed", envId: "remote",
      workspaceDir: project.workspaceDir,
      originTopicId: projectTopic.id, projectId: project.id });
    const withStatus = renderSidebar([project], [projectTopic],
      { tickets: [tk, { ...tk, id: "c", status: "stopped", cleanupPending: true }] });
    expect(withStatus).toContain('aria-label="1 项执行失败，1 项待处理"');
    expect(withStatus).toContain('data-notice="failed"');

    const html = renderSidebar();
    for (const token of ["Kulo", "工作站", "项目讨论", "离线", 'data-online="false"', 'data-selected="true"', 'aria-label="选择项目设备"']) expect(html).toContain(token);
    expect(html).not.toContain("kulo-device-local-tag");
    for (const btn of html.match(/<button\b[\s\S]*?<\/button>/g) ?? []) expect(btn.match(/<button\b/g)).toHaveLength(1);

    const listing: ProjectDirectoryListing = {
      deviceId: "remote", path: "/projects", parentPath: "/",
      entries: [{ name: ".git", path: "/projects/.git" }, { name: "Kulo", path: "/projects/Kulo" },
        { name: "release.v2", path: "/projects/release.v2" }],
    };
    const browserHtml = renderToStaticMarkup(<ProjectDirectoryBrowser listing={listing} browsing={false} creating={false} onBrowse={() =>
      {}} />);
    expect(browserHtml).not.toContain(".git");
    expect(browserHtml).toContain('aria-label="Kulo"');
    expect(browserHtml).toContain('aria-label="上一级目录"');
    expect(renderToStaticMarkup(<ProjectDirectoryBrowser listing={{ ...listing, entries: [{ name: ".git", path: "/p/.git" }] }} browsing={false} creating={false} onBrowse={() =>
        {}} />)).toContain("没有可见子目录");
  });

  it("orders current device first across sidebar and dialog, handles triggers/menus, grouping, and bad storage",
    () => {
    vi.spyOn(Dropdown, "Popover").mockImplementation(({ children }) => <>{children}</>);
    vi.spyOn(Select, "Popover").mockImplementation(({ children }) => <>{children}</>);
    vi.spyOn(Modal, "Backdrop").mockImplementation(({ children }) => <>{children}</>);
    vi.spyOn(Modal, "Container").mockImplementation(({ children }) => <>{children}</>);
    vi.spyOn(Modal, "Dialog").mockImplementation(({ children }) => <>{children}</>);

    const mkEnv = (id: string, name: string, online: boolean): EnvNodeDescriptor => ({
      id, name, kind: id === "local" ? "local" : "reverse-ws", online, platform: "darwin", arch: "arm64", rootDir: `/${id}`, capabilities: ["fs"], connectedAt: 1, lastSeenAt: 1,
    });
    const html = renderSidebar(
      [{ ...project, id: "ph", deviceId: "local", deviceName: "Macmini.local", availability: "ready" },
        { ...project, id: "pm", deviceId: "macbook", deviceName: "Dev-Laptop.local", availability: "ready" }],
      [{ ...projectTopic, projectId: "pm" }],
      { envs: [mkEnv("local", "Macmini.local", true), mkEnv("studio", "Office-Studio.local", false),
        mkEnv("macbook", "Dev-Laptop.local", true)], connected: true, currentDeviceId: "macbook" },
    );
    const menuSlice = html.slice(html.indexOf('aria-label="项目设备"'));
    expect(menuSlice.indexOf("Dev-Laptop.local")).toBeLessThan(menuSlice.indexOf("Macmini.local"));
    expect(menuSlice.indexOf("Macmini.local")).toBeLessThan(menuSlice.indexOf("Office-Studio.local"));
    expect(menuSlice.indexOf("kulo-device-local-tag")).toBeLessThan(menuSlice.indexOf("Dev-Laptop.local"));

    const dialogHtml = renderToStaticMarkup(
      <CreateProjectDialog
        devices={[{ id: "local", name: "Macmini.local", online: true, rootDir: "/hub" },
          { id: "studio", name: "Office-Studio.local", online: false, rootDir: "/s" }, { id: "macbook", name: "Dev-Laptop.local", online: true, rootDir: "/m" }]}
        currentDeviceId="macbook"
        initialDeviceId="macbook"
        onCreated={() => {}}
        onClose={() => {}}
      />,
    );
    const listSlice = dialogHtml.slice(dialogHtml.indexOf('aria-label="项目所在设备"'));
    expect(listSlice.indexOf("Dev-Laptop.local")).toBeLessThan(listSlice.indexOf("Macmini.local"));
    expect(listSlice.indexOf("Macmini.local")).toBeLessThan(listSlice.indexOf("Office-Studio.local"));

    const triggers: Array<() => void> = [];
    const OrigTrigger = Disclosure.Trigger;
    vi.spyOn(Disclosure, "Trigger").mockImplementation((p) => {
      triggers.push(() => p.onPress?.({} as never));
      return <OrigTrigger {...p} />;
    });
    const onSelectedProjectChange = vi.fn();
    renderSidebar([project, { ...project, id: "project-2", name: "第二个项目" }], [projectTopic], { onSelectedProjectChange });
    triggers[1]!();
    expect(onSelectedProjectChange).toHaveBeenCalledExactlyOnceWith("project-2");

    const menuActions: Array<(k: string) => void> = [];
    const OrigMenu = Dropdown.Menu;
    vi.spyOn(Dropdown, "Menu").mockImplementation((p) => {
      if (p["aria-label"] === "项目设备" && p.onAction) menuActions.push((k) => p.onAction?.(k, {}));
      return <OrigMenu {...p} />;
    });
    const onCreatingChange = vi.fn();
    renderSidebar([project], [projectTopic], { connected: true, onCreatingChange });
    menuActions[0]!("create");
    expect(onCreatingChange).toHaveBeenCalledExactlyOnceWith(true);

    vi.stubGlobal("localStorage", { getItem: (k: string) => (k.endsWith(":device") ? '"*"' : "null") });
    const grouped = renderSidebar([project,
      { ...project, id: "p2", deviceId: "laptop", deviceName: "笔记本", name: "第二个项目", availability: "ready" }]);
    expect(grouped).toContain('aria-label="工作站的项目"');
    expect(grouped).toContain('aria-label="笔记本的项目"');

    expect(renderToStaticMarkup(<TopicRow layout="project" topic={projectTopic} selected attentionCount={1} onSelect={() =>
      {}} onPatch={() => {}} onRequestDelete={() => {}} />)).toContain('aria-current="page"');
    expect(renderToStaticMarkup(<TaskStatus status="waiting" waiting={{ reason: "env", since: 1 }} />)).toContain("等待设备");
    expect(renderToStaticMarkup(<TaskStatus status="stopped" cleanupPending />)).toContain("清理待确认");
    const projHtml = renderToStaticMarkup(
      <KuloTaskProjection
        detail={{ ticket: { id: "t1", commandId: "c1", title: "修复测试", goal: "修复测试",
          scope: project.workspaceDir,
          role: "developer", status: "waiting", envId: project.deviceId, workspaceDir: project.workspaceDir, projectId: project.id, workerConversationId: 3, runEpoch: 1, createdAt: 1, updatedAt: 1, waiting: { reason: "env",
            since: 1 } }, transcript: [], live: { busy: false, activeTools: [], queuedCount: 0 } }}
        roleLabel="开发"
        projectName={project.name}
        onAnswerBlocker={async () => {}}
        onStop={() => {}}
        onRetry={() => {}}
        onArchiveClose={() => {}}
        onDefer={() => {}}
        onOpenOrigin={() => {}}
        onOpenProject={() => {}}
      />,
    );
    expect(projHtml).toContain("原会话");
    expect(projHtml).toContain("等待设备");
  });
});

describe("project-model and REST helpers", () => {
  it("handles topic boundaries, device filtering/ordering, ticket scoping, and path helpers",
    () => {
    const topics: TopicSummary[] = [
      makeTopic({ id: "root", master: true, pinned: true }),
      makeTopic({ id: "plain" }),
      makeTopic({ id: "a", projectId: "p", updatedAt: 5 }),
      makeTopic({ id: "b", projectId: "p", pinned: true, updatedAt: 3 }),
      makeTopic({ id: "del", projectId: "p", deletedAt: 7 }),
    ];
    expect(ordinaryTopics(topics).map((x) => x.id)).toEqual(["plain"]);

    const devs = [{ id: "local", name: "Hub", online: true, rootDir: "/hub" },
      { id: "laptop", name: "笔记本", online: true, rootDir: "/home" }];
    expect(initialProjectDevice(null, "local", false, devs)).toBe(ALL_PROJECT_DEVICES);
    expect(initialProjectDevice(null, "laptop", true, devs)).toBe("laptop");
    expect(initialProjectDevice("removed", "laptop", true, devs)).toBe("laptop");

    const watch = { id: "watch", name: "Watch", status: "online", deviceKind: "watchos", rootDir: "" } as const;
    expect(projectDevices([], [{ deviceId: "watch", deviceName: "Watch", availability: "ready" } as ProjectView], [watch])).toEqual([]);
    expect(projectDevices([], [], [
      { id: "local", name: "Macmini.local", status: "online", rootDir: "/h" },
      { id: "studio", name: "Studio", status: "offline", rootDir: "/s" },
      { id: "macbook", name: "Laptop", status: "online", rootDir: "/m" },
    ], "macbook").map((d) => d.id)).toEqual(["macbook", "local", "studio"]);

    const tasks: TicketCardView[] = [
      makeTicket({ id: "o", originTopicId: "plain", projectId: "p", status: "waiting" }),
      makeTicket({ id: "a1", originTopicId: "a", projectId: "q", status: "pausing" }),
      makeTicket({ id: "done", originTopicId: "a", projectId: "p", status: "ready" }),
    ];
    expect(scopeTickets(tasks, "project", "plain", "p").map((t) => t.id)).toEqual(["o", "done"]);
    expect(projectTickets("p", topics, tasks).filter(unfinishedTicket).map((t) => t.id)).toEqual(["o", "a1"]);
    expect(ticketWaitLabel({ reason: "env", since: 1 })).toBe("等待设备");

    expect(joinProjectDirectory("/projects/", "Kulo")).toBe("/projects/Kulo");
    expect(joinProjectDirectory("C:/Projects", "Kulo")).toBe("C:\\Projects\\Kulo");
    expect(joinProjectDirectory("\\\\server\\share", "项目 文件")).toBe("\\\\server\\share\\项目 文件");
    for (const bad of ["", ".", "..", "../escape", "a\\b", "a\0b"]) expect(() => joinProjectDirectory("/projects", bad)).toThrow();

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
    await kuloRest.deleteProject("p / 1", true);
    await kuloRest.createTopic("首条", "project-1", { draft: true });
    expect(req.mock.calls[0]![0]).toBe("/api/projects");
    expect(new URL(req.mock.calls[1]![0],
      "http://kulo.invalid").searchParams.get("path")).toBe("C:\\项目 & 文件");
    expect(req.mock.calls[2]![0]).toBe("/api/projects/p%20%2F%201");
    expect(JSON.parse(req.mock.calls[2]![1].body)).toEqual({ stopTasks: true });
    expect(JSON.parse(req.mock.calls[3]![1].body)).toEqual({ title: "首条", projectId: "project-1", draft: true });
  });
});
