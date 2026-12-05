import { isValidElement, type ReactNode } from "react";
import { Popover } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../kulo-i18n";
import { TopicContextMenu } from "./topic-context-menu";

const hooks = vi.hoisted(() => ({ cells: [] as unknown[], cursor: 0 }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.cells)) hooks.cells[index] = typeof initial === "function" ? initial() : initial;
      return [
        hooks.cells[index],
        (value: unknown) => {
          hooks.cells[index] = typeof value === "function" ? value(hooks.cells[index]) : value;
        },
      ];
    },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.cells)) hooks.cells[index] = { current: initial };
      return hooks.cells[index];
    },
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

function collectText(node: ReactNode): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(collectText);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return collectText(node.props.children);
}

function findDialog(node: ReactNode): ReactNode | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findDialog(child);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  if (node.type === Popover.Dialog) return node;
  return findDialog(node.props.children);
}

afterEach(() => {
  hooks.cells = [];
  hooks.cursor = 0;
  setLanguage("zh-CN");
});

describe("TopicContextMenu ACP popover content", () => {
  it("renders only the archive-and-start-new action on master topic under ACP without unknown metrics or compact action", () => {
    const zhTree = TopicContextMenu({
      topicId: "root",
      conversationId: 7,
      isMasterTopic: true,
      isLocalTopic: false,
      isMainBrain: true,
      connected: true,
      liveBusy: false,
      context: { window: 0, softLimit: 0, warnLimit: 0 },
    });
    const zhText = collectText(findDialog(zhTree)).join(" ");
    expect(zhText).toContain("归档并开始新对话");
    expect(zhText).not.toContain("当前占用");
    expect(zhText).not.toContain("未知");
    expect(zhText).not.toContain("模型窗口");
    expect(zhText).not.toContain("整理上下文");

    hooks.cells = [];
    hooks.cursor = 0;
    setLanguage("en");
    const enTree = TopicContextMenu({
      topicId: "root",
      conversationId: 7,
      isMasterTopic: true,
      isLocalTopic: false,
      isMainBrain: true,
      connected: true,
      liveBusy: false,
      context: undefined,
    });
    const enText = collectText(findDialog(enTree)).join(" ");
    expect(enText).toContain("Archive and start new conversation");
    expect(enText).not.toContain("Active");
    expect(enText).not.toContain("Unknown");
    expect(enText).not.toContain("Model window");
    expect(enText).not.toContain("Compact context");
  });
});
