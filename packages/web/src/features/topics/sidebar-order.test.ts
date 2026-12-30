import { describe, expect, it } from "vitest";
import { applySidebarOrder, moveSidebarEntry, sidebarDropSlots } from "./sidebar-order";

describe("sidebar order", () => {
  const agents = [{ id: "agent:a" }, { id: "bot:a" }, { id: "agent:b" }];
  const tree = [
    { id: "pin", pinned: true }, { id: "pin2", pinned: true },
    { id: "a" }, { id: "x", parentId: "a" }, { id: "y", parentId: "a" },
    { id: "b" }, { id: "z", parentId: "b" },
  ];

  it("moves an agent in either direction and ignores adjacent or stale drops", () => {
    const { gapFor } = sidebarDropSlots(agents);
    expect(moveSidebarEntry(agents, "agent:b", 0)).toEqual(["agent:b", "agent:a", "bot:a"]);
    expect(moveSidebarEntry(agents, "agent:a", 3)).toEqual(["bot:a", "agent:b", "agent:a"]);
    expect(moveSidebarEntry(agents, "bot:a", 1)).toBeUndefined();
    expect(moveSidebarEntry(agents, "bot:a", 2)).toBeUndefined();
    expect(gapFor("agent:a", "bot:a", "on")).toBeUndefined();
    expect(gapFor("deleted", "bot:a", "before")).toBeUndefined();
    expect(gapFor("agent:a", "deleted", "after")).toBeUndefined();
  });

  it("inserts at a topic boundary, including after the last expanded child", () => {
    const { gapFor } = sidebarDropSlots(tree);
    expect(gapFor("a", "z", "after")).toBe(tree.length);
    expect(moveSidebarEntry(tree, "a", tree.length)).toEqual(["b", "a"]);
    expect(gapFor("b", "pin2", "after")).toBe(2);
    expect(gapFor("b", "a", "before")).toBe(2);
    expect(gapFor("b", "a", "after")).toBeUndefined();
    expect(gapFor("b", "x", "after")).toBeUndefined();
    expect(gapFor("a", "pin", "before")).toBeUndefined();
    expect(gapFor("pin", "b", "before")).toBeUndefined();
    expect(moveSidebarEntry(tree, "pin", 2)).toEqual(["pin2", "pin"]);
  });

  it("keeps child items within their parent and skips solitary groups", () => {
    const { canMove, gapFor } = sidebarDropSlots(tree);
    expect(canMove({ id: "z", parentId: "b" })).toBe(false);
    expect(gapFor("x", "z", "after")).toBeUndefined();
    expect(gapFor("x", "y", "after")).toBe(5);
    expect(gapFor("x", "b", "before")).toBe(5);
    expect(moveSidebarEntry(tree, "x", 5)).toEqual(["y", "x"]);
  });

  it("restores saved positions without mutating incoming data or reintroducing removed rows", () => {
    const ids = ["deleted", "bot:a", "agent:a"];
    expect(applySidebarOrder(agents, ids).map(r => r.id)).toEqual(["bot:a", "agent:a", "agent:b"]);
    expect(applySidebarOrder(agents, ids, true).map(r => r.id)).toEqual(["agent:b", "bot:a", "agent:a"]);
    expect(agents.map(r => r.id)).toEqual(["agent:a", "bot:a", "agent:b"]);
    expect(applySidebarOrder(agents, [])).toBe(agents);
  });
});
