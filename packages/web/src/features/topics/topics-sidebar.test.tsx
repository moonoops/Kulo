import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProjectView, TicketCardView, TopicSummary } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../kulo-i18n";
import { NEUTRAL_HEALTH_SUMMARY_EN, NEUTRAL_HEALTH_SUMMARY_ZH } from "../notifications/session-notification-format";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { localizeTopicPreview, TopicRow, type TopicRowActivity } from "./topic-row";
import { TopicsSidebar } from "./topics-sidebar";

const { createPresses } = vi.hoisted(() => ({ createPresses: [] as Array<() => void> }));
vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      if (typeof props.className === "string" && props.className.includes("kulo-navigation-create")) {
        createPresses.push(() => props.onPress?.({} as never));
      }
      return <actual.Button {...props} />;
    },
  };
});
vi.mock("./agent-terminal", () => ({ AgentTerminal: () => null }));
vi.mock("./conversation-model-settings", () => ({ ConversationModelSettings: () => null }));
vi.mock("../projects/projects-sidebar", () => ({ ProjectsSidebar: () => null }));
vi.mock("../voice/voice-context", () => ({ useVoiceWorkspace: () => null }));

const topic = (id: string, patch: Partial<TopicSummary> = {}) => makeTopic({ id, title: id, ...patch });

function renderSidebar(topics: TopicSummary[], patch: Partial<ComponentProps<typeof TopicsSidebar>> = {}) {
  createPresses.length = 0;
  return renderToStaticMarkup(
    <TopicsSidebar
      agentName="Kulo"
      connected={false}
      terminalEntries={[]}
      onAgentClick={vi.fn()}
      settingsMode={false}
      settingsModule="appearance"
      onSelectSettingsModule={vi.fn()}
      onEnterSettings={vi.fn()}
      onExitSettings={vi.fn()}
      topics={topics}
      projects={[]}
      onProjectsChange={vi.fn()}
      onTopicsChange={vi.fn()}
      activeTopicId="recent"
      tickets={[]}
      envs={[]}
      settings={null}
      showProcess={false}
      onShowProcessChange={vi.fn()}
      onSettingsUpdated={vi.fn()}
      onCreateTopic={vi.fn(async () => {})}
      onSelectTopic={vi.fn()}
      onPatchTopic={vi.fn(async () => {})}
      onDeleteTopic={vi.fn(async () => {})}
      searchFocusRequest={0}
      searchQuery=""
      onSearchQueryChange={vi.fn()}
      messagesCount={0}
      {...patch}
    />,
  );
}

function renderList(topics: TopicSummary[], patch: Partial<ComponentProps<typeof TopicsSidebar>> = {}) {
  const nav = renderSidebar(topics, patch).match(/<nav\b[^>]*aria-label="话题列表"[^>]*>([\s\S]*?)<\/nav>/);
  expect(nav).not.toBeNull();
  return nav![1]!;
}

const ids = (html: string) => Array.from(html.matchAll(/data-topic-id="([^"]+)"/g), (m) => m[1]);

describe("TopicsSidebar navigation", () => {
  it("scopes failures and cleanup counts and renders flat pinned-first topics without groups", () => {
    const tk: TicketCardView = makeTicket({ id: "failed", status: "failed", originTopicId: "recent" });
    const withStatus = renderList([topic("recent")], {
      tickets: [tk, { ...tk, id: "cleanup", status: "stopped", cleanupPending: true }, { ...tk, id: "other", originTopicId: "other" }],
    });
    expect(withStatus).toContain('aria-label="1 项执行失败，1 项待处理"');
    expect(withStatus).toContain('data-notice="failed"');
    expect(withStatus).toContain("kulo-topic-failure");
    expect(withStatus).not.toContain("kulo-topic-attention");

    const html = renderList([
      topic("recent", { updatedAt: Date.now() }),
      topic("older"),
      topic("pinned-one", { pinned: true }),
      topic("pinned-two", { pinned: true }),
    ]);
    expect(ids(html)).toEqual(["pinned-one", "pinned-two", "recent", "older"]);
    expect(html).not.toMatch(/<h[1-6]\b/);
    for (const g of ["今天", "更早", "置顶"]) expect(html).not.toContain(`>${g}<`);
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="older操作"');
  });

  it("enforces search, archive, project, and master boundaries with shared body-size empty copy", () => {
    const html = renderList([
      topic("recent", { title: "设备检查" }),
      topic("other", { title: "写作讨论" }),
      topic("archived", { title: "设备归档", archived: true }),
      topic("project", { title: "设备项目", projectId: "project-1" }),
      topic("deleted", { title: "设备删除", deletedAt: 1 }),
    ], { searchQuery: "设备" });
    expect(ids(html)).toEqual(["recent"]);
    expect(html).not.toContain("已归档");

    const withMaster = [topic("root", { title: "Kulo", master: true, pinned: true }), topic("recent", { title: "Kulo 界面优化" })];
    expect(ids(renderList(withMaster))).toEqual(["recent"]);
    expect(ids(renderList(withMaster, { searchQuery: "Kulo" }))).toEqual(["recent"]);
    expect(renderList([topic("archived", { archived: true })])).toContain("暂无话题");

    for (const [markup, msg] of [
      [renderList([]), "暂无话题"],
      [renderList([topic("recent")], { searchQuery: "不存在" }), "没有匹配的话题"],
    ]) {
      expect(markup).toMatch(new RegExp(`<p class="[^"]*\\btext-sm\\b[^"]*">${msg}</p>`));
    }
  });

  it("manages create button state across topics, active projects, offline, and missing project", () => {
    const html = renderSidebar([], { connected: true });
    const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1]!;
    const actions = Array.from(footer.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)).filter((b) => b[1]!.includes("kulo-navigation-create"));
    expect(actions).toHaveLength(1);
    expect(actions[0]![1]).toContain("button--ghost");
    expect(footer.indexOf("新建话题")).toBeLessThan(footer.indexOf("设置"));
    expect(footer).toContain('aria-label="搜索话题"');

    const onCreateTopic = vi.fn(async () => {});
    const onSearchQueryChange = vi.fn();
    renderSidebar([], { connected: true, onCreateTopic, onSearchQueryChange, searchQuery: "旧话题" });
    createPresses[0]!();
    expect(onCreateTopic).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(onSearchQueryChange).toHaveBeenCalledExactlyOnceWith("");

    const project: ProjectView = {
      id: "project-1", name: "界面优化", deviceId: "local", deviceName: "本机",
      workspaceDir: "/projects/ui", directoryId: "directory-1", revision: 1, grantRevision: 1,
      notes: "", createdAt: 1, updatedAt: 1, availability: "ready",
    };
    const onCreateInProj = vi.fn(async () => {});
    const projHtml = renderSidebar([topic("pt", { projectId: project.id })], { projects: [project], activeTopicId: "pt", connected: true, onCreateTopic: onCreateInProj });
    expect(projHtml).toContain('aria-label="在 界面优化 新建话题"');
    expect(projHtml).toContain('aria-label="搜索项目和会话"');
    createPresses[0]!();
    expect(onCreateInProj).toHaveBeenCalledExactlyOnceWith(project.id);

    const disabledCreate = vi.fn(async () => {});
    for (const patch of [{ connected: false }, { connected: true, projectNavigation: { projectId: "missing", sequence: 1 } }]) {
      const disHtml = renderSidebar([], { ...patch, onCreateTopic: disabledCreate });
      expect(disHtml.match(/<button\b[^>]*class="[^"]*kulo-navigation-create[^>]*>/)?.[0]).toContain('disabled=""');
      createPresses[0]!();
    }
    expect(disabledCreate).not.toHaveBeenCalled();
  });
});

function renderRow(
  layout: "topic" | "project",
  activity?: TopicRowActivity,
  attentionCount = 0,
  selected = false,
  failureCount = 0,
  topicPatch: Partial<TopicSummary> = {},
) {
  return renderToStaticMarkup(
    <TopicRow
      topic={makeTopic({ id: "topic-1", title: "检查设备连接", ...topicPatch })}
      layout={layout}
      selected={selected}
      activity={activity}
      attentionCount={attentionCount}
      failureCount={failureCount}
      onSelect={() => {}}
      onPatch={() => {}}
      onRequestDelete={() => {}}
    />,
  );
}

describe.each(["topic", "project"] as const)("%s TopicRow", (layout) => {
  it("renders running, queued, idle, failure, and capped attention states with accessible labels", () => {
    const running = renderRow(layout, { running: true, queued: false, unread: true }, 2, true);
    expect(running).toContain('aria-current="page"');
    expect(running).toContain('aria-label="正在处理，有新进度，2 项待处理"');
    expect(running).toContain("kulo-thinking-indicator--compact");
    expect(running).toContain('data-notice="attention"');

    const queued = renderRow(layout, { running: false, queued: true, unread: false }, 2);
    expect(queued).toContain('aria-label="排队中，2 项待处理"');
    expect(queued).not.toContain("kulo-thinking-indicator");

    const idle = renderRow(layout, { running: false, queued: false, unread: false });
    expect(idle).not.toContain('role="img"');
    expect(idle.match(/class="kulo-topic-state-slot"/g)).toHaveLength(2);

    const failed = renderRow(layout, { running: true, queued: true, unread: true }, 2, false, 1);
    expect(failed).toContain('aria-label="正在处理，1 项执行失败，有新进度，2 项待处理"');
    expect(failed).toContain('data-notice="failed"');
    expect(failed).not.toContain("kulo-topic-attention");

    const capped = renderRow(layout, { running: false, queued: false, unread: true }, 14);
    expect(capped).toContain('aria-label="有新进度，14 项待处理"');
    expect(capped).toContain('class="kulo-topic-attention">9+</span>');
  });

  it("exposes quick pin/archive actions, neutral menu trigger, and pinned/archived attributes", () => {
    const html = renderRow(layout);
    expect(html).toContain('aria-label="置顶：检查设备连接"');
    expect(html).toContain('aria-label="归档：检查设备连接"');
    expect(html).toContain('aria-label="检查设备连接操作"');
    expect(html).toContain('data-action-count="3"');

    const pinned = renderRow(layout, undefined, 0, false, 0, { pinned: true, archived: true });
    expect(pinned).toContain('data-pinned="true"');
    expect(pinned).toContain('aria-label="取消置顶：检查设备连接"');
    expect(pinned).toContain('aria-label="恢复话题：检查设备连接"');
    expect(pinned).toContain("kulo-topic-pinned");
  });
});

describe("neutral delete menu guard and neutral health preview", () => {
  afterEach(() => setLanguage("zh-CN"));

  it("keeps dropdown delete entries neutral with delete icon across navigation and settings", () => {
    const webSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    for (const rel of [
      "features/topics/topic-row.tsx",
      "features/projects/projects-sidebar.tsx",
      "features/settings/workers-module.tsx",
      "features/settings/machines-module.tsx",
      "features/settings/image-capabilities-panel.tsx",
      "features/settings/external-agents-list.tsx",
    ]) {
      const source = fs.readFileSync(path.join(webSrc, rel), "utf8");
      expect(source, rel).not.toMatch(/<Dropdown\.Item\b[^>]*\bvariant="danger"/);
    }
    expect(fs.readFileSync(path.join(webSrc, "features/topics/topic-row.tsx"), "utf8")).toContain('<KuloIcon name="delete" size={16} />');
    expect(fs.readFileSync(path.join(webSrc, "features/projects/projects-sidebar.tsx"), "utf8")).toContain('<KuloIcon name="delete" size={16} />');
  });

  it("localizes neutral health summary in English while preserving ordinary previews", () => {
    setLanguage("zh-CN");
    expect(localizeTopicPreview(NEUTRAL_HEALTH_SUMMARY_ZH)).toBe(NEUTRAL_HEALTH_SUMMARY_ZH);
    expect(localizeTopicPreview("普通回复预览")).toBe("普通回复预览");

    setLanguage("en");
    expect(localizeTopicPreview(NEUTRAL_HEALTH_SUMMARY_ZH)).toBe(NEUTRAL_HEALTH_SUMMARY_EN);
    const html = renderRow("topic", undefined, 0, false, 0, { title: NEUTRAL_HEALTH_SUMMARY_ZH });
    expect(html).toContain(NEUTRAL_HEALTH_SUMMARY_EN.replaceAll("&", "&amp;"));
    expect(html).not.toContain(NEUTRAL_HEALTH_SUMMARY_ZH);
  });
});
