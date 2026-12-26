import type { WorkspaceAgent } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic } from "../../../test/helpers/fixtures";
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
  { ...profile, id: "evolver", name: "Evolver", topicId: "review", systemRole: "evolver" },
];
const group = makeTopic({ id: "team", collaboration: { kind: "topic", members: ["kulo", "orchestrator"], adminId: "orchestrator", revision: 1 } });
const solo = makeTopic({ id: "solo", collaboration: { kind: "topic", members: ["orchestrator"], revision: 1 } });
const item = makeTopic({ id: "old-item", collaboration: { kind: "item", members: ["orchestrator"], parentId: group.id, revision: 1 } });

async function open(options: { id?: string; parentId?: string; activeTopicId?: string } = {}) {
  const calls = dom.mockHttp({ "POST /api/collaboration/topics": group });
  const ctx = { agents, available: true, editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(), reload: vi.fn() };
  await dom.mount(<CollaborationContext.Provider value={ctx}>
    <TopicEditor activeTopicId="root" {...options} topics={[group, solo, item]} projects={[]} envs={[]} connected
      onProjectsChange={vi.fn()} onTopicsChange={vi.fn()} onClose={vi.fn()} />
  </CollaborationContext.Provider>);
  return calls;
}

describe("topic participants", () => {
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

  it.each([["plan", "Kulo"], ["ordinary-chat", "Orchestrator"], ["review", "Evolver"]])(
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

  it("inherits available chat members while preserving existing items and coordinator-only groups", async () => {
    await open({ parentId: group.id });
    expect(named("移除 Kulo")).toBeTruthy();
    expect(find("移除 调度", "button")).toBeUndefined();
    await dom.unmount();
    await open({ id: item.id });
    expect(named("移除 调度")).toBeTruthy();
    await dom.unmount();
    await open({ parentId: solo.id });
    expect(named("移除 调度")).toBeTruthy();
    expect(find("移除 Kulo", "button")).toBeUndefined();
  });
});
