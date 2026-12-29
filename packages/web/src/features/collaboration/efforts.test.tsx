import { act } from "react";
import type { TopicSummary, WorkspaceEffortView } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic, noop } from "../../../test/helpers/fixtures";
import { CollaborationContext } from "./context";

const dom = createDomHarness();
const { q, qa, mount, press, click, mockHttp } = dom;
let menu: typeof import("../chat/effort-menu");
let workspace: typeof import("./workspace");
let toast: typeof import("@heroui/react").toast;
beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("FocusEvent", window.FocusEvent ?? Event);
  ({ toast } = await import("@heroui/react"));
  menu = await import("../chat/effort-menu");
  workspace = await import("./workspace");
});
afterEach(async () => { vi.restoreAllMocks(); await dom.cleanup(); });
afterAll(() => dom.teardown());

const base = "/api/collaboration/";
const get = (id: string) => "GET " + base + "efforts?topicId=" + encodeURIComponent(id);
const post = "POST " + base + "efforts";
const agents = "GET " + base + "agents";
const root = makeTopic({ id: "root", master: true });
const direct = makeTopic({ id: "agent/a+b", collaboration: { kind: "direct", revision: 1, members: ["alice"] } });
const group = makeTopic({ id: "team", collaboration: { kind: "topic", revision: 5, members: ["alice", "bob"] } });
const item = makeTopic({ id: "item", collaboration: { ...group.collaboration!, kind: "item", parentId: "team" } });
const options = [{ id: "off" }, { id: "high" }, { id: "xhigh" }, { id: "deep", label: "探索" }];
const member = { id: "alice", name: "Alice", defaultLevel: "high", options };
const fixed = { id: "bob", name: "Bob", defaultLevel: "off", options: [{ id: "off" }] };
const snapshot = (topic: TopicSummary, revision = "rev-1", effort?: string): WorkspaceEffortView => {
  const isGroup = topic === group || topic === item;
  return {
    topicId: topic.id, revision,
    ...isGroup && { groupId: group.id },
    members: isGroup ? [{ ...member, effort }, fixed] : [{ ...member, defaultLevel: effort ?? "high" }],
  };
};

function View({ topic, scope, connected }: { topic: TopicSummary; scope: string; connected: boolean }) {
  const { value } = workspace.useWorkspaceCollaboration({ changeAssistant: vi.fn(), topics: [topic], connected, scope,
    activeTopicId: topic.id, projects: [], envs: [], settings: null,
    onProjectsChange: noop, onTopicsChange: noop, onSettingsUpdated: noop, openTopic: noop, navigate: noop });
  return <CollaborationContext.Provider value={value}>
    <menu.DirectEffortMenu />
    <menu.MemberEffortMenu agentId="alice" className="choose">Alice</menu.MemberEffortMenu>
    <menu.MemberEffortMenu agentId="alice" inlineText className="mention">@Alice</menu.MemberEffortMenu>
    <menu.MemberEffortMenu agentId="bob">Bob</menu.MemberEffortMenu>
    <menu.MemberEffortMenu agentId="removed">Former member</menu.MemberEffortMenu>
  </CollaborationContext.Provider>;
}
const render = (topic = root, scope = "device", connected = true) => mount(<View {...{ topic, scope, connected }} />);
const entries = () => qa('[role="menuitemradio"]');
const directLabel = () => q(".kulo-chat-effort")?.textContent;

describe("conversation thinking effort", () => {
  it("ignores a stale plan-service suggestion but keeps its namesake and the original history", async () => {
    const legacy = { ...member, id: "orchestrator", name: "管家" };
    const custom = { ...fixed, name: "Orchestrator" };
    const oldGroup = { ...group, collaboration: { ...group.collaboration!, members: [legacy.id, custom.id] } };
    const oldDirect = makeTopic({ id: "plan", collaboration: { kind: "direct", members: [legacy.id], revision: 3 } });
    const calls = mockHttp({ [agents]: [legacy, custom].map(m => ({ ...m, topicId: m.id, enabled: true })),
      [get(group.id)]: { ...snapshot(group), members: [legacy, custom] } });
    function Legacy({ active }: { active: TopicSummary }) {
      const { value, historyOnly } = workspace.useWorkspaceCollaboration({ topics: [oldGroup, oldDirect], activeTopicId: active.id,
        changeAssistant: vi.fn(), connected: true, projects: [], envs: [], settings: null,
        onProjectsChange: noop, onTopicsChange: noop, onSettingsUpdated: noop, openTopic: noop, navigate: noop });
      return <>{historyOnly}<output>{value.efforts?.view?.members.map(m => m.name).join(",")}</output></>;
    }
    await mount(<Legacy active={oldGroup} />);
    expect(q("output").textContent).toBe("Orchestrator");
    await mount(<Legacy active={oldDirect} />);
    expect(q('[role="status"]').textContent).toContain("历史会话只读");
    expect(calls.some(c => c.key === get(oldDirect.id))).toBe(false);
    expect(calls.every(c => c.method === "GET")).toBe(true);
  });

  it("honors every disabled direct broadcast even while profiles and mention options are stale", async () => {
    const offline = (id: string) => makeTopic({ id, collaboration: { kind: "direct", members: [id], revision: 2, enabled: false } });
    const alice = offline("alice"), bob = offline("bob");
    mockHttp({ [agents]: [member, fixed].map(m => ({ ...m, topicId: m.id, enabled: true })), [get(group.id)]: snapshot(group) });
    function Team({ chats }: { chats: TopicSummary[] }) {
      const { value, historyOnly } = workspace.useWorkspaceCollaboration({ topics: [group, ...chats], activeTopicId: group.id,
        changeAssistant: vi.fn(), connected: true, projects: [], envs: [], settings: null,
        onProjectsChange: noop, onTopicsChange: noop, onSettingsUpdated: noop, openTopic: noop, navigate: noop });
      return <>{historyOnly}<output>{value.agents.filter(a => a.enabled !== false).map(a => a.id).join(",")}/
        {value.efforts?.view?.members.map(m => m.id).join(",")}</output></>;
    }
    await mount(<Team chats={[alice, bob]} />);
    expect(q("output").textContent).toBe("/");
    expect(q('[role="status"]').textContent).toContain("所有成员均已停用");
    await mount(<Team chats={[alice]} />);
    expect(q("output").textContent).toBe("bob/bob");
    expect(q('[role="status"]')).toBeNull();
    await mount(<Team chats={[]} />);
    expect(q("output").textContent).toBe("alice,bob/alice,bob");
  });

  it.each([root, direct])("saves the persistent default and reloads the roster for $id", async topic => {
    let view = snapshot(topic);
    const calls = mockHttp({ [agents]: [], [get(topic.id)]: () => view,
      [post]: () => view = snapshot(topic, "rev-2", "deep") });
    await render(topic);
    expect(directLabel()).toBe("High");
    expect(q(".choose")).toBeNull();
    await click("High");
    expect(entries().map(e => e.textContent)).toEqual(["Off", "High", "XHigh", "探索"]);
    expect(entries()[1].getAttribute("aria-checked")).toBe("true");
    await click("探索", '[role="menuitemradio"]');
    expect(calls.filter(c => c.key === post).map(c => c.body)).toEqual([
      { agentId: "alice", topicId: topic.id, revision: "rev-1", thinkingLevel: "deep" },
    ]);
    expect(directLabel()).toBe("探索");
    expect(calls.filter(c => c.key === agents)).toHaveLength(2);
  });

  it.each([group, item])("pins a value equal to the default, then clears only the group choice in $id", async topic => {
    let view = snapshot(topic);
    const calls = mockHttp({ [agents]: [], [get(topic.id)]: () => view, [post]: vi.fn()
      .mockImplementationOnce(() => view = snapshot(topic, "rev-2", "high"))
      .mockImplementationOnce(() => view = snapshot(topic, "rev-3")) });
    await render(topic);
    expect(directLabel()).toBeUndefined();
    expect(qa("button").map(el => el.textContent)).toEqual(["Alice"]);
    expect(q(".mention")?.getAttribute("role")).toBe("button");
    await press(q(".mention"));
    expect(entries()[0].textContent).toBe("默认（High）");
    expect(entries()[0].getAttribute("aria-checked")).toBe("true");
    await click("High", '[role="menuitemradio"]');
    await press(q(".choose"));
    expect(entries().find(el => el.getAttribute("aria-checked") === "true")?.textContent).toBe("High");
    await click("默认（High）", '[role="menuitemradio"]');
    expect(calls.filter(c => c.key === post).map(c => c.body)).toEqual([
      { agentId: "alice", topicId: topic.id, revision: "rev-1", thinkingLevel: "high" },
      { agentId: "alice", topicId: topic.id, revision: "rev-2", thinkingLevel: null },
    ]);
  });

  it("keeps the previous label on refresh, and ignores abandoned requests after changing Hub or topic", async () => {
    let finish!: (v: WorkspaceEffortView) => void;
    const delayed = new Promise<WorkspaceEffortView>(r => { finish = r; });
    mockHttp({ [agents]: [], [get(root.id)]: vi.fn().mockReturnValueOnce(snapshot(root))
      .mockReturnValueOnce(delayed).mockReturnValueOnce(snapshot(root, "rev-3", "off")),
    [get(item.id)]: snapshot(item) });
    await render();
    await render({ ...root, effortRevision: 2 });
    expect(directLabel()).toBe("High");
    await render(root, "other-hub");
    await act(async () => finish(snapshot(root, "rev-2", "xhigh")));
    expect(directLabel()).toBe("Off");
    await render(item);
    expect(directLabel()).toBeUndefined();
    await render(makeTopic({ id: "local-topic:unsaved" }));
    expect(q("[aria-haspopup]")).toBeNull();
    await render(root, "device", false);
    expect(q("[aria-haspopup]")).toBeNull();
  });

  it("closes stale menus when the agent editor saves and removes the selector for fixed-effort models", async () => {
    const next = snapshot(root, "updated", "xhigh");
    mockHttp({ [agents]: [], [get(root.id)]: vi.fn().mockReturnValueOnce(snapshot(root))
      .mockReturnValueOnce(next).mockReturnValue({ ...next, revision: "fixed", members: [fixed] }) });
    await render();
    await click("High");
    expect(entries()).toHaveLength(4);
    await act(async () => { window.dispatchEvent(new Event("kulo:workspace-agents-changed")); });
    expect(entries()).toHaveLength(0);
    expect(directLabel()).toBe("XHigh");
    await render({ ...root, effortRevision: 3 });
    expect(directLabel()).toBeUndefined();
  });

  it("recovers from a failed read and preserves the last confirmed level when a write fails", async () => {
    const danger = vi.spyOn(toast, "danger").mockReturnValue("toast");
    mockHttp({ [agents]: [], [get(root.id)]: vi.fn().mockReturnValueOnce(Response.json({}, { status: 503 }))
      .mockReturnValue(snapshot(root)), [post]: Response.json({}, { status: 503 }) });
    await render();
    expect(directLabel()).toBeUndefined();
    const retry = danger.mock.calls[0]?.[1]?.actionProps?.onPress;
    await act(async () => { retry?.({} as never); });
    await click("High");
    await click("Off", '[role="menuitemradio"]');
    expect(danger).toHaveBeenCalledTimes(2);
    expect(directLabel()).toBe("High");
  });

  it("rejects stale revisions without silently resubmitting, then uses the refreshed choice", async () => {
    const warning = vi.spyOn(toast, "warning").mockReturnValue("toast");
    const calls = mockHttp({ [agents]: [], [get(root.id)]: vi.fn().mockReturnValueOnce(snapshot(root))
      .mockReturnValue(snapshot(root, "rev-3", "off")), [post]: Response.json({ code: "collaboration_changed" }, { status: 409 }) });
    await render();
    await click("High");
    await click("XHigh", '[role="menuitemradio"]');
    expect(warning).toHaveBeenCalledOnce();
    expect(directLabel()).toBe("Off");
    expect(calls.filter(c => c.key === post)).toHaveLength(1);
  });

  it("does not replace another conversation when a pending save completes", async () => {
    let finish!: (v: WorkspaceEffortView) => void;
    const delayed = new Promise<WorkspaceEffortView>(r => { finish = r; });
    mockHttp({ [agents]: [], [get(root.id)]: snapshot(root), [get(item.id)]: snapshot(item), [post]: () => delayed });
    await render();
    await click("High");
    await click("Off", '[role="menuitemradio"]');
    expect(q(".kulo-chat-effort").getAttribute("aria-disabled")).toBe("true");
    await render(item);
    await act(async () => finish(snapshot(root, "rev-2", "off")));
    expect(directLabel()).toBeUndefined();
    expect(q(".choose").getAttribute("aria-disabled")).not.toBe("true");
  });
});
