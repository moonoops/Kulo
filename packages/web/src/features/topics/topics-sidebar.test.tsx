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
import { CollaborationContext, type CollaborationContextValue } from "../collaboration/context";
import { TopicAvatar } from "./topic-avatar";
import { localizeTopicPreview, TopicRow, type TopicRowActivity } from "./topic-row";
import { TopicsSidebar } from "./topics-sidebar";

const { createPresses, settingsPresses, exitSettingsPresses } = vi.hoisted(() => ({
  createPresses: [] as Array<() => void>, settingsPresses: [] as Array<() => void>, exitSettingsPresses: [] as Array<() => void>,
}));
vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  return { ...actual, Button: (props: ComponentProps<typeof actual.Button>) => {
      if (typeof props.className === "string" && props.className.includes("kulo-navigation-create")) {
        createPresses.push(() => props.onPress?.({} as never));
      }
      if (typeof props.className === "string" && props.className.includes("kulo-settings-back")) {
        exitSettingsPresses.push(() => props.onPress?.({} as never));
      }
      if (props["aria-label"] === "设置") settingsPresses.push(() => props.onPress?.({} as never));
      return <actual.Button {...props} />;
    },
  };
});
vi.mock("./agent-terminal", () => ({ AgentTerminal: () => null }));
vi.mock("./conversation-model-settings", () => ({ ConversationModelSettings: () => null }));
vi.mock("../voice/voice-context", () => ({ useVoiceWorkspace: () => null }));

const topic = (id: string, patch: Partial<TopicSummary> = {}) => makeTopic({ id, title: id, ...patch });

function renderSidebar(topics: TopicSummary[], patch: Partial<ComponentProps<typeof TopicsSidebar>> = {}, context: Partial<CollaborationContextValue> = {}) {
  createPresses.length = 0;
  settingsPresses.length = 0;
  exitSettingsPresses.length = 0;
  return renderToStaticMarkup(<CollaborationContext.Provider value={{
    agents: [], available: true, reload: vi.fn(async () => {}), editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(), ...context,
  }}><TopicsSidebar agentName="Kulo" connected={false} terminalEntries={[]} onAgentClick={vi.fn()}
      settingsMode={false} settingsModule="appearance" onSelectSettingsModule={vi.fn()} onEnterSettings={vi.fn()}
      onExitSettings={vi.fn()} topics={topics} projects={[]} onTopicsChange={vi.fn()}
      activeTopicId="recent" tickets={[]} envs={[]} settings={null}
      onSettingsUpdated={vi.fn()} onSelectTopic={vi.fn()}
      onPatchTopic={vi.fn(async () => {})} onDeleteTopic={vi.fn(async () => {})}
      onSearchConversations={vi.fn()} {...patch} /></CollaborationContext.Provider>);
}

function renderList(topics: TopicSummary[], patch: Partial<ComponentProps<typeof TopicsSidebar>> = {}) {
  const nav = renderSidebar(topics, patch).match(/<nav\b[^>]*aria-label="话题列表"[^>]*>([\s\S]*?)<\/nav>/);
  expect(nav).not.toBeNull();
  return nav![1]!;
}

const ids = (html: string) => Array.from(html.matchAll(/data-topic-id="([^"]+)"/g), (m) => m[1]);

describe("TopicsSidebar navigation", () => {
  const agents = ["Kulo", "Neon", "Astra", "Carbon", "Helium"].map(name => ({
    id: name.toLowerCase(), name, topicId: name === "Kulo" ? "root" : `private-${name}`, instructions: "", memory: "", revision: 1,
  }));
  const members = agents.map(agent => agent.id);

  it("keeps up to three faces and puts overflow dots inside the default topic avatar only", () => {
    const render = (count: number, avatar?: string) => renderToStaticMarkup(
      <TopicAvatar title="Group" agents={agents} members={members.slice(0, count)} avatar={avatar} size={36} />,
    );
    for (const n of [0, 1, 2, 3, 4, 5]) {
      const html = render(n);
      expect(html).toContain("kulo-topic-avatar-stack");
      expect(html.match(/class="kulo-workspace-avatar"/g) ?? []).toHaveLength(Math.min(n, 3));
      expect(html.includes("kulo-topic-avatar-more")).toBe(n > 3);
    }
    const custom = render(5, "gameboy-bot");
    expect(custom).not.toContain("kulo-topic-avatar-stack");
    expect(custom.match(/class="kulo-workspace-avatar"/g)).toHaveLength(1);
  });

  it("isolates work by conversation without losing notices or duplicating the execution indicator", () => {
    const topics = ["one", "two"].map(id => topic(id, { collaboration: { kind: "topic", members, revision: 1 } }));
    const active = { running: true, working: true, queued: false, unread: true };
    const render = (topicActivity: Record<string, TopicRowActivity>, connected = true) =>
      renderSidebar(topics, { connected, topicActivity }, { agents });
    const group = render({ one: active });
    expect(group.match(/data-working="true"/g)).toHaveLength(1);
    expect(group).toMatch(/data-topic-id="one".*data-working="true".*aria-label="正在工作，有新进度".*data-notice="unread"/s);
    expect(group).not.toContain("kulo-thinking-indicator");
    expect(group).not.toContain("Neon，正在工作");
    const both = render({ two: active, "private-Neon": active });
    expect(both.match(/data-working="true"/g)).toHaveLength(2);
    expect(both).toContain('aria-label="Neon，有新进度，正在工作"');
    expect(render({ one: active, "private-Neon": active }, false)).not.toContain("正在工作");
    const thinking = render({ one: { ...active, working: false } });
    expect(thinking).not.toContain('data-working="true"');
    expect(thinking).toContain("kulo-thinking-indicator--compact");
    const item = topic("child", { collaboration: { kind: "item", parentId: "one", members, revision: 1 } });
    const nested = renderSidebar([...topics, item], { connected: true, topicActivity: { child: active } }, { agents });
    expect(nested).not.toContain('data-working="true"');
    expect(nested).toContain("kulo-thinking-indicator--compact");
  });

  it("restores each list independently for this Hub identity and keeps topic families together", () => {
    const stored = new Map([
      ["kulo:sidebar-order:agents:hub-a", JSON.stringify(["agent:neon", "agent:evolver"])],
      ["kulo:sidebar-order:topics:hub-a", JSON.stringify(["y", "x", "b", "a"])],
      ["kulo:sidebar-order:topics:hub-b", JSON.stringify(["b", 1])],
    ]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null });
    try {
      const agents = ["Evolver", "Neon"].map(name => ({
        id: name.toLowerCase(), name, topicId: name, instructions: "", memory: "", revision: 1,
      }));
      const topics = [topic("a"), topic("b"), topic("new"), topic("p", { pinned: true }),
        ...["x", "y"].map(id => topic(id, { collaboration: { kind: "item", parentId: "a", members: [], revision: 1 } }))];
      const view = (deliveryScope: string) => renderSidebar(topics, { deliveryScope }, { agents });
      const ordered = view("hub-a");
      expect(ids(ordered)).toEqual(["p", "new", "b", "a", "y", "x"]);
      expect(ordered).toMatch(/aria-label="Neon".*aria-label="Evolver"/s);
      const fallback = view("hub-b");
      expect(ids(fallback)).toEqual(["p", "a", "x", "y", "b", "new"]);
      expect(fallback).toMatch(/aria-label="Evolver".*aria-label="Neon"/s);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not read activity for hidden rows in settings", () => {
    const read = vi.fn();
    const topicActivity = new Proxy({}, { get: read });
    const topics = [topic("first"), topic("second")];
    expect(ids(renderSidebar(topics, { settingsMode: true, topicActivity }))).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(ids(renderSidebar(topics, { topicActivity }))).toEqual(["first", "second"]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps only the user menu and direct settings action in the chat footer", () => {
    const selectPage = vi.fn(), enterSettings = vi.fn();
    const props = { onSelectSettingsPage: selectPage, onEnterSettings: enterSettings };
    const html = renderSidebar([], props);
    const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1]!;
    expect(footer.match(/<button\b/g)).toHaveLength(2);
    expect(footer).toContain('aria-label="我，用户菜单"');
    expect(footer).toContain('aria-expanded="false"');
    expect(footer).not.toMatch(/计划|剩余额度/);
    expect(settingsPresses).toHaveLength(1);
    settingsPresses[0]!();
    expect(enterSettings).toHaveBeenCalledOnce();
    expect(selectPage).not.toHaveBeenCalled();
    const exitSettings = vi.fn();
    const settingsHtml = renderSidebar([], { ...props, settingsMode: true, onExitSettings: exitSettings });
    expect(settingsHtml).not.toContain("用户菜单");
    const settingsFooter = settingsHtml.match(/<footer\b[^>]*class="[^"]*kulo-navigation-footer[^"]*"[^>]*>([\s\S]*?)<\/footer>/)?.[1] ?? "";
    expect(settingsFooter).toContain("kulo-settings-back");
    expect(settingsFooter).toContain("button--lg");
    expect(settingsFooter).toContain("返回对话");
    expect(settingsHtml.indexOf("搜索设置")).toBeLessThan(settingsHtml.indexOf("kulo-settings-back"));
    expect(exitSettingsPresses).toHaveLength(1);
    exitSettingsPresses[0]!();
    expect(exitSettings).toHaveBeenCalledOnce();
  });

  it("scopes failures and cleanup counts and renders flat pinned-first topics without groups", () => {
    const tk: TicketCardView = makeTicket({ id: "failed", status: "failed", originTopicId: "recent" });
    const withStatus = renderList([topic("recent")], {
      tickets: [tk, { ...tk, id: "cleanup", status: "stopped", cleanupPending: true }, { ...tk, id: "other", originTopicId: "other" }],
    });
    expect(withStatus).toContain('aria-label="1 项执行失败，1 项待处理"');
    expect(withStatus).toContain('data-notice="failed"');
    expect(withStatus).toContain("kulo-topic-failure");
    expect(withStatus).not.toContain("kulo-topic-attention");

    const html = renderList([topic("recent", { updatedAt: Date.now() }), topic("older"),
      topic("pinned-one", { pinned: true }), topic("pinned-two", { pinned: true }),]);
    expect(ids(html)).toEqual(["pinned-one", "pinned-two", "recent", "older"]);
    expect(html).not.toMatch(/<h[1-6]\b/);
    for (const g of ["今天", "更早", "置顶"]) expect(html).not.toContain(`>${g}<`);
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="older操作"');
  });

  it("lists directory-bound topics and excludes archived and master conversations with shared body-size empty copy", () => {
    const html = renderList([topic("recent", { title: "设备检查" }), topic("other", { title: "写作讨论" }),
      topic("archived", { title: "设备归档", archived: true }), topic("project", { title: "设备项目", projectId: "project-1" }),
      topic("deleted", { title: "设备删除", deletedAt: 1 }),]);
    expect(ids(html)).toEqual(["recent", "other", "project"]);
    expect(html).not.toContain("已归档");

    const withMaster = [topic("root", { title: "Kulo", master: true, pinned: true }), topic("recent", { title: "Kulo 界面优化" })];
    expect(ids(renderList(withMaster))).toEqual(["recent"]);
    expect(renderList([topic("archived", { archived: true })])).toContain("暂无话题");

    expect(renderList([])).toMatch(/<p class="[^"]*\btext-sm\b[^"]*">暂无话题<\/p>/);
  });

  it("collapses system Orchestrator and disabled direct chats even after rename, while keeping ordinary namesakes and enabled Evolver", () => {
    const agents = [
      { id: "orchestrator", systemRole: "orchestrator" as const, name: "Planner", topicId: "plan" },
      { id: "evolver", systemRole: "evolver" as const, name: "Reviewer", topicId: "review", enabled: false },
      { id: "user-orch", name: "Orchestrator", topicId: "ordinary-orch" },
      { id: "user", name: "Evolver", topicId: "ordinary" },
    ].map(agent => ({ ...agent, instructions: "", memory: "", revision: 1 }));
    const html = renderSidebar(agents.map(a => topic(a.topicId, {
      title: a.name, collaboration: { kind: "direct", members: [a.id], revision: 1 },
    })), {}, { agents });
    expect(html).not.toContain('aria-label="Planner"');
    expect(html).not.toContain("Reviewer");
    expect(html.indexOf('aria-label="Orchestrator"')).toBeGreaterThan(0);
    expect(html.indexOf('aria-label="Evolver"')).toBeGreaterThan(html.indexOf('aria-label="Orchestrator"'));

    const withEnabledEvolver = renderSidebar([], {}, {
      agents: agents.map(a => a.id === "evolver" ? { ...a, enabled: true } : a),
    });
    expect(withEnabledEvolver).not.toContain('aria-label="Planner"');
    expect(withEnabledEvolver).toContain('aria-label="Reviewer"');
  });

  it("lists an agent once and keeps manual item completion and quick actions under the parent", () => {
    const html = renderSidebar([
      topic("coder", { title: "Coder", collaboration: { kind: "direct", members: ["agent"], revision: 1 } }),
      topic("task", { title: "事项", collaboration: { kind: "item", parentId: "parent", members: ["agent"], done: true, revision: 1 } }),
      topic("parent", { title: "开发", collaboration: { kind: "topic", members: ["agent"], revision: 1 } }),
    ], { connected: true }, {
      agents: [{ id: "agent", name: "Coder", topicId: "coder", instructions: "", memory: "", revision: 1 }],
    });
    expect(ids(html)).toEqual(["parent", "task"]);
    expect(html).toContain('aria-label="Coder 设置"');
    expect(html).toContain('aria-label="收起 开发"');
    expect(html).toContain('aria-label="完成事项 事项"');
    expect(html).toContain('data-done="true"');
    expect(html).toContain('aria-label="置顶：事项"');
    expect(html).toContain('aria-label="归档：事项"');
    expect(html).not.toContain("line-through");
  });

  it("hides a disabled custom Agent's direct chat and keeps its topic and item across re-enabling", () => {
    const agent = { id: "neon", name: "Neon", topicId: "private", instructions: "", memory: "", revision: 1 };
    const render = (enabled: boolean) => renderSidebar([
      topic("private", { title: agent.name, collaboration: { kind: "direct", members: [agent.id], revision: 1, enabled } }),
      topic("team", { collaboration: { kind: "topic", members: [agent.id], revision: 1 } }),
      topic("task", { collaboration: { kind: "item", members: [agent.id], parentId: "team", revision: 1 } }),
    ], {}, { agents: [{ ...agent, enabled }] });
    const offline = render(false);
    expect(ids(offline)).toEqual(["team", "task"]);
    expect(offline).not.toContain('aria-label="Neon 设置"');
    const online = render(true);
    expect(ids(online)).toEqual(["team", "task"]);
    expect(online).toContain('aria-label="Neon 设置"');
  });

  it("always offers topic search and creation, including when a legacy conversation is active", () => {
    const html = renderSidebar([], { connected: true });
    const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1]!;
    const header = html.match(/<header\b[^>]*>([\s\S]*?)<\/header>/)?.[1]!;
    const actions = Array.from(header.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)).filter((b) => b[1]!.includes("kulo-navigation-create"));
    expect(actions).toHaveLength(1);
    expect(actions[0]![1]).toContain("button--ghost");
    expect(header).toContain('aria-label="新建话题"');
    expect(header).toContain('aria-label="搜索对话正文"');
    expect(footer).toContain('aria-label="设置"');
    expect(footer).not.toContain(">设置<");
    expect(footer).not.toMatch(/新建话题|搜索话题|持续任务|已归档/);

    const editTopic = vi.fn();
    renderSidebar([], { connected: true }, { editTopic });
    createPresses[0]!();
    expect(editTopic).toHaveBeenCalledExactlyOnceWith();

    const project: ProjectView = { id: "project-1", name: "界面优化", deviceId: "local", deviceName: "本机",
      workspaceDir: "/projects/ui", directoryId: "directory-1", revision: 1, grantRevision: 1,
      notes: "", createdAt: 1, updatedAt: 1, availability: "ready",
    };
    const legacy = topic("pt", { title: "检查设备", projectId: project.id });
    const props = { projects: [project], activeTopicId: legacy.id, connected: true, onSearchConversations: vi.fn() };
    const active = renderSidebar([legacy], props, { editTopic });
    expect(active).toMatch(/<h2[^>]*>话题<\/h2>/);
    expect(active).toContain('aria-label="搜索对话正文"');
    expect(active).toContain('aria-label="新建话题"');
    expect(active).not.toMatch(/切换话题或项目|搜索项目|项目列表|新建项目|在 界面优化 新建话题/);
    expect(active).toContain('aria-current="page"');
    createPresses[0]!();
    expect(editTopic.mock.calls).toEqual([[], []]);
    for (const connected of [false, true]) {
      const disabled = renderSidebar([], { connected }, { editTopic, available: !connected });
      expect(disabled.match(/<button\b[^>]*class="[^"]*kulo-navigation-create[^>]*>/)?.[0]).toContain('disabled=""');
      createPresses[0]!();
    }
    expect(editTopic).toHaveBeenCalledTimes(2);
    const paused = renderSidebar([legacy], { ...props, projects: [{ ...project, dataPolicy: "device_only" }] });
    expect(paused).not.toContain(legacy.title);
    expect(paused).not.toContain(project.workspaceDir);
  });

  it("keeps old item IDs navigable, with no task status until explicitly marked", () => {
    const parent = topic("discussion", { title: "界面", collaboration: { kind: "topic", members: ["kulo"], revision: 1 } });
    const item = topic("history", { projectId: "old", title: "旧讨论", collaboration: {
      kind: "item", members: ["kulo"], parentId: parent.id, revision: 1,
    } });
    const html = renderList([item, parent], { activeTopicId: item.id });
    expect(ids(html)).toEqual([parent.id, item.id]);
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="标记完成 旧讨论"');
    expect(html).not.toContain('type="checkbox"');
  });
});

function renderRow(activity?: TopicRowActivity, attentionCount = 0, selected = false,
  failureCount = 0, topicPatch: Partial<TopicSummary> = {},) {
  return renderToStaticMarkup(<TopicRow topic={makeTopic({ id: "topic-1", title: "检查设备连接", ...topicPatch })}
      selected={selected} activity={activity} attentionCount={attentionCount} failureCount={failureCount} onSelect={() => {}}
      onPatch={() => {}} onRequestDelete={() => {}} />,);
}

describe("TopicRow", () => {
  it("renders unified left rings and right soft badges across working, unread counts, attention, failure, and disconnected states", () => {
    const running = renderRow({ running: true, queued: false, unread: true, unreadCount: 3 }, 2, true);
    expect(running).toContain('aria-current="page"');
    expect(running).toContain('aria-label="正在处理，有新进度，2 项待处理"');
    expect(running).toContain("kulo-thinking-indicator--compact");
    expect(running).toContain('data-notice="attention"');
    expect(running).toContain(">?<");

    const queued = renderRow({ running: false, queued: true, unread: false }, 2);
    expect(queued).toContain('aria-label="2 项待处理"');
    expect(queued).not.toContain("排队中");
    expect(queued).not.toContain("kulo-thinking-indicator");

    const idle = renderRow({ running: false, queued: false, unread: false });
    expect(idle).not.toContain('role="img"');
    expect(idle.match(/class="kulo-topic-state-slot"/g)).toHaveLength(2);

    const failed = renderRow({ running: true, queued: true, unread: true, unreadCount: 4 }, 2, false, 1);
    expect(failed).toContain('aria-label="正在处理，1 项执行失败，有新进度，2 项待处理"');
    expect(failed).toContain('data-notice="failed"');
    expect(failed).toContain(">!<");
    expect(failed).not.toContain("kulo-topic-attention");

    const unreadCount = renderRow({ running: false, queued: false, unread: true, unreadCount: 120 });
    expect(unreadCount).toContain('data-notice="unread"');
    expect(unreadCount).toContain(">99+<");

    const capped = renderRow({ running: false, queued: false, unread: true, unreadCount: 5 }, 14);
    expect(capped).toContain('aria-label="有新进度，14 项待处理"');
    expect(capped).toContain('data-status-kind="attention">?<');
  });

  it("shows disconnected dimming and right unlink badge for offline external workspace agents and unlinked personal bots", () => {
    const offlineAgent = {
      id: "codex-agent", name: "Codex", topicId: "private-codex", instructions: "", memory: "", revision: 1,
      assistant: { defaultModel: "", thinkingLevel: "medium" as const, mainBrain: { provider: "acp:codex" as const, modelId: "gpt-5", thinkingLevel: "medium" as const, clientId: "client-1" } },
    };
    const settings = {
      blocks: { roles: { value: {} } },
      externalClients: {
        "client-1": { id: "client-1", kind: "codex", envId: "mac-mini", models: [], updatedAt: 1 },
      },
    } as never;
    const envs = [{ id: "mac-mini", name: "Mac mini", kind: "reverse-ws", online: false, platform: "darwin", arch: "arm64", rootDir: "/", capabilities: [], connectedAt: 1, lastSeenAt: 1 }] as never;
    const html = renderSidebar([], {
      connected: true,
      settings,
      envs,
      personalBots: [{
        accountId: "grok-1", agentKind: "grok-bot", label: "GrokBot", enabled: true, hasToken: true, hasWebhook: false,
        privacyTier: "public_safe", connected: false, createdAt: 1, updatedAt: 1,
      }],
      onSelectPersonalBot: vi.fn(),
    }, { agents: [offlineAgent] });
    expect(html).toContain('aria-label="Codex，已断线"');
    expect(html.match(/data-disconnected="true"/g)?.length).toBeGreaterThanOrEqual(4);
    expect(html.match(/data-status-kind="disconnected"/g)).toHaveLength(2);
    expect(html).not.toContain('data-ring="');
  });

  it("exposes quick pin/archive actions, neutral menu trigger, and pinned/archived attributes", () => {
    const html = renderRow();
    expect(html).toContain('aria-label="置顶：检查设备连接"');
    expect(html).toContain('aria-label="归档：检查设备连接"');
    expect(html).toContain('aria-label="检查设备连接操作"');
    expect(html).toContain('data-action-count="3"');

    const pinned = renderRow(undefined, 0, false, 0, { pinned: true, archived: true });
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
    for (const rel of ["features/topics/topic-row.tsx",
      "features/settings/agents-module.tsx",
      "features/settings/machines-module.tsx",
      "features/settings/image-capabilities-panel.tsx",
      "features/settings/external-agents-list.tsx",
    ]) {
      const source = fs.readFileSync(path.join(webSrc, rel), "utf8");
      expect(source, rel).not.toMatch(/<Dropdown\.Item\b[^>]*\bvariant="danger"/);
    }
    expect(fs.readFileSync(path.join(webSrc, "features/topics/topic-row.tsx"), "utf8")).toContain('<KuloIcon name="delete" size={16} />');
  });

  it("localizes neutral health summary in English while preserving ordinary previews", () => {
    setLanguage("zh-CN");
    expect(localizeTopicPreview(NEUTRAL_HEALTH_SUMMARY_ZH)).toBe(NEUTRAL_HEALTH_SUMMARY_ZH);
    expect(localizeTopicPreview("普通回复预览")).toBe("普通回复预览");

    setLanguage("en");
    expect(localizeTopicPreview(NEUTRAL_HEALTH_SUMMARY_ZH)).toBe(NEUTRAL_HEALTH_SUMMARY_EN);
    const html = renderRow(undefined, 0, false, 0, { title: NEUTRAL_HEALTH_SUMMARY_ZH });
    expect(html).toContain(NEUTRAL_HEALTH_SUMMARY_EN.replaceAll("&", "&amp;"));
    expect(html).not.toContain(NEUTRAL_HEALTH_SUMMARY_ZH);
  });
});
