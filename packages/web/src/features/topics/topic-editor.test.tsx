import { act } from "react";
import type { TopicSummary, WorkspaceAgent } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { CollaborationContext } from "../collaboration/context";

const dom = createDomHarness();
const { click, find, named, press, q, qa } = dom;
let TopicEditor: typeof import("./topic-editor").TopicEditor;

beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("Image", window.Image);
  vi.stubGlobal("InputEvent", window.InputEvent ?? Event);
  vi.stubGlobal("FocusEvent", window.FocusEvent ?? Event);
  ({ TopicEditor } = await import("./topic-editor"));
});
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());

const profile = { revision: 1, instructions: "", memory: "" };
const agents: WorkspaceAgent[] = [
  { ...profile, id: "kulo", name: "Kulo", topicId: "root", systemRole: "kulo" },
  { ...profile, id: "orchestrator", name: "调度", topicId: "plan", systemRole: "orchestrator", avatar: "owl" },
  { ...profile, id: "ordinary", name: "Orchestrator", topicId: "ordinary-chat" },
  { ...profile, id: "legacy-plan", name: "旧版计划", topicId: "legacy-chat", systemRole: "orchestrator" },
  { ...profile, id: "evolver", name: "Evolver", topicId: "review", systemRole: "evolver" },
  { ...profile, id: "neon", name: "Neon", topicId: "neon-chat", enabled: false },
];
const group = makeTopic({ id: "team", collaboration: { kind: "topic", members: ["kulo", "orchestrator"], adminId: "orchestrator", revision: 1 } });
const solo = makeTopic({ id: "solo", collaboration: { kind: "topic", members: ["orchestrator"], revision: 1 } });
const item = makeTopic({ id: "old-item", collaboration: { kind: "item", members: ["orchestrator"], parentId: group.id, revision: 1 } });
const mixed = makeTopic({ id: "mixed", collaboration: { kind: "topic", members: ["neon", "kulo"], adminId: "neon", revision: 2 } });
const mixedItem = makeTopic({ id: "mixed-item", collaboration: { kind: "item", members: ["neon", "kulo"], parentId: mixed.id, revision: 1 } });

async function open(options: { id?: string; parentId?: string; activeTopicId?: string } = {}) {
  const calls = dom.mockHttp({ "POST /api/collaboration/topics": group });
  const ctx = { agents, available: true, editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(), reload: vi.fn() };
  await dom.mount(<CollaborationContext.Provider value={ctx}>
    <TopicEditor activeTopicId="root" {...options} topics={[group, solo, item, mixed, mixedItem]} projects={[]} envs={[]} connected
      onProjectsChange={vi.fn()} onTopicsChange={vi.fn()} onClose={vi.fn()} />
  </CollaborationContext.Provider>);
  return calls;
}

describe("topic participants", () => {
  it.each(["create", "edit", "reject"])("handles a topic broadcast before the save response (%s)", async mode => {
    const editing = mode === "edit";
    const pending = deferred<TopicSummary>();
    const calls = dom.mockHttp({ "POST /api/collaboration/topics": () => pending.promise });
    const navigation = deferred<void>();
    const onClose = vi.fn(), openTopic = vi.fn(() => navigation.promise);
    const ctx = { agents, available: true, editAgent: vi.fn(), editTopic: vi.fn(), openTopic, reload: vi.fn() };
    const render = (topics: TopicSummary[]) => dom.mount(<CollaborationContext.Provider value={ctx}>
      <TopicEditor id={editing ? group.id : undefined} topics={topics} projects={[]} envs={[]} connected
        onProjectsChange={vi.fn()} onTopicsChange={vi.fn()} onClose={onClose} />
    </CollaborationContext.Provider>);
    const saved = makeTopic({ id: editing ? group.id : "new", title: "讨论组",
      collaboration: { kind: "topic", members: ["kulo"], revision: editing ? 2 : 1 } });
    await render([group]);
    if (!editing) {
      await dom.fill("名称", group.title);
      expect(dom.field("名称").getAttribute("aria-invalid")).toBe("true");
      expect(named("创建").hasAttribute("disabled")).toBe(true);
    }
    await dom.fill("名称", saved.title);
    await click(editing ? "保存" : "创建");
    expect(calls).toHaveLength(1);
    await render([saved]);
    expect(dom.field("名称").getAttribute("aria-invalid")).not.toBe("true");
    expect(document.body.textContent).not.toMatch(/名称已使用|话题已在其他窗口修改/);
    expect(onClose).not.toHaveBeenCalled();
    expect(openTopic).not.toHaveBeenCalled();
    if (mode === "reject") {
      await act(async () => pending.reject(new Error("保存未成功")));
      expect(dom.field("名称").value).toBe(saved.title);
      expect(dom.field("名称").getAttribute("aria-invalid")).toBe("true");
      expect(document.body.textContent).toContain("保存未成功");
      expect(onClose).not.toHaveBeenCalled();
      expect(openTopic).not.toHaveBeenCalled();
      await dom.fill("名称", "换个名称");
      expect(named("创建").hasAttribute("disabled")).toBe(false);
    } else {
      await act(async () => pending.resolve(saved));
      if (!editing) {
        expect(openTopic).toHaveBeenCalledWith(saved.id, "created");
        expect(onClose).not.toHaveBeenCalled();
        expect(dom.field("名称").getAttribute("aria-invalid")).not.toBe("true");
        await act(async () => navigation.resolve());
      }
      expect(onClose).toHaveBeenCalledOnce();
      expect(openTopic).toHaveBeenCalledTimes(editing ? 0 : 1);
    }
  });

  it("starts with Kulo and lets the owner invite an ordinary namesake, keeping both portraits", async () => {
    const calls = await open();
    const avatar = named("更换头像");
    expect(qa(".kulo-workspace-avatar", avatar)).toHaveLength(1);
    expect(named("移除 Kulo")).toBeTruthy();
    await click("添加成员");
    expect(qa('[role="menuitem"]').map(el => el.textContent)).toEqual(["Orchestrator", "Evolver"]);
    await click("Orchestrator", '[role="menuitem"]');
    expect(qa(".kulo-workspace-avatar", avatar)).toHaveLength(2);
    expect(q(".kulo-topic-avatar-stack + .kulo-cat-picker-check", avatar)).toBeTruthy();
    await dom.fill("名称", "New team");
    await click("创建");
    expect(calls[0]?.body).toMatchObject({ members: ["kulo", "ordinary"] });
  });

  it("excludes the reserved ID when an older server does not identify its role", async () => {
    const previous = agents[1]!;
    agents[1] = { ...previous, systemRole: undefined };
    try {
      await open({ activeTopicId: previous.topicId });
      expect(named("移除 Kulo")).toBeTruthy();
      await click("添加成员");
      expect(qa('[role="menuitem"]').map(el => el.textContent)).toEqual(["Orchestrator", "Evolver"]);
    } finally {
      agents[1] = previous;
    }
  });

  it.each([["plan", "Kulo"], ["ordinary-chat", "Orchestrator"], ["review", "Evolver"], ["neon-chat", "Kulo"]])(
    "defaults to an eligible direct chat member when starting from %s", async (activeTopicId, name) => {
      await open({ activeTopicId });
      expect(qa('button[aria-label^="移除 "]').map(el => el.getAttribute("aria-label"))).toEqual(["移除 " + name]);
    });

  it("preserves old memberships and admin on rename without offering the system coordinator as a new admin", async () => {
    const calls = await open({ id: group.id });
    expect(named("移除 调度")).toBeTruthy();
    const admins = q('button[aria-haspopup="listbox"]');
    expect(admins.textContent).toContain("调度");
    await dom.fill("名称", "Renamed");
    await click("保存");
    expect(calls[0]?.body).toMatchObject({ members: ["kulo", "orchestrator"], adminId: "orchestrator" });
    await press(admins);
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["无", "Kulo"]);
  });

  it("labels a disabled custom admin and retains their membership on unrelated edits", async () => {
    const calls = await open({ id: mixed.id });
    expect(named("移除 Neon").parentElement?.textContent).toContain("已停用");
    expect(named("移除 Kulo").parentElement?.textContent).not.toContain("已停用");
    const admins = q('button[aria-haspopup="listbox"]');
    expect(admins.textContent).toContain("Neon（已停用）");
    await dom.fill("名称", "Renamed");
    await click("保存");
    expect(calls[0]?.body).toMatchObject({ members: ["neon", "kulo"], adminId: "neon" });
    await press(admins);
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["无", "Kulo"]);
  });

  it("allows removing a disabled member from an existing item but excludes them from new items", async () => {
    const calls = await open({ id: mixedItem.id });
    expect(named("移除 Neon").parentElement?.textContent).toContain("已停用");
    await click("移除 Neon");
    expect(named("添加成员").hasAttribute("disabled")).toBe(true);
    await click("保存");
    expect(calls[0]?.body).toMatchObject({ parentId: mixed.id, members: ["kulo"] });
    await dom.unmount();
    await open({ parentId: mixed.id });
    expect(find("移除 Neon", "button")).toBeUndefined();
    expect(named("移除 Kulo")).toBeTruthy();
  });

  it("keeps existing items, inheriting only the parent's chat participants for new items", async () => {
    await open({ parentId: group.id });
    expect(named("移除 Kulo")).toBeTruthy();
    expect(find("移除 调度", "button")).toBeUndefined();
    await dom.unmount();
    await open({ id: item.id });
    expect(named("移除 调度")).toBeTruthy();
    await dom.unmount();
    const calls = await open({ parentId: solo.id });
    expect(find("移除 调度", "button")).toBeUndefined();
    expect(find("移除 Kulo", "button")).toBeUndefined();
    expect(document.body.textContent).toContain("请先为所属话题添加一位可参与对话的成员");
    await dom.fill("事项名称", "Review");
    expect(find("创建", "button")?.hasAttribute("disabled")).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
