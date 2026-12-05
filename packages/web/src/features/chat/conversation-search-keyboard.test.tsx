import { isValidElement, type ComponentProps, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { Button, ListBox, SearchField } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSearchPage } from "@kulo/protocol";
import { ConversationSearchDialog } from "./conversation-library";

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
  };
});

vi.mock("../../kulo-i18n", () => ({
  useI18n: () => ({ t: (zh: string) => zh, language: "zh-CN" }),
}));

function findElement<P>(tree: ReactNode, type: unknown): ReactElement<P> | undefined {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const hit = findElement<P>(child, type);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode }>(tree)) return undefined;
  if (tree.type === type) return tree as ReactElement<P>;
  return findElement<P>(tree.props.children, type);
}

function findElements<P>(tree: ReactNode, type: unknown): ReactElement<P>[] {
  const matches: ReactElement<P>[] = [];
  const visit = (node: ReactNode) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!isValidElement<{ children?: ReactNode }>(node)) return;
    if (node.type === type) matches.push(node as ReactElement<P>);
    visit(node.props.children);
  };
  visit(tree);
  return matches;
}

function makeKeyEvent(overrides: Partial<KeyboardEvent<HTMLInputElement>> & { isComposing?: boolean } = {}) {
  const { isComposing = false, ...rest } = overrides;
  return {
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    keyCode: 13,
    nativeEvent: { isComposing },
    preventDefault: vi.fn(),
    ...rest,
  } as unknown as KeyboardEvent<HTMLInputElement>;
}

describe("ConversationSearchDialog Spotlight keyboard flow", () => {
  beforeEach(() => {
    hooks.cells = [];
    hooks.cursor = 0;
  });

  function renderWithState(state: { query?: string; currentOnly?: boolean; page?: ConversationSearchPage; loading?: boolean }) {
    // State slots in ConversationSearchDialog:
    // 0: query, 1: currentOnly, 2: page, 3: loading, 4: error, 5: attempt
    // Ref slots: 6: request, 7: input, 8: resultsListRef, 9: composingRef
    hooks.cells = [
      state.query ?? "灯光",
      state.currentOnly ?? false,
      state.page ?? { items: [] },
      state.loading ?? false,
      "",
      0,
      { current: null },
      { current: null },
      { current: null },
      { current: false },
    ];
    hooks.cursor = 0;
    const onOpenChange = vi.fn();
    const onNavigate = vi.fn();
    const tree = ConversationSearchDialog({
      isOpen: true,
      onOpenChange,
      topicId: "root",
      onNavigate,
    });
    const searchInput = findElement<ComponentProps<typeof SearchField.Input>>(tree, SearchField.Input)!;
    const listBox = findElement<ComponentProps<typeof ListBox>>(tree, ListBox);
    const buttons = findElements<ComponentProps<typeof Button>>(tree, Button);
    return {
      searchInput,
      listBox,
      buttons,
      resultsListRef: hooks.cells[8] as { current: unknown },
      onOpenChange,
      onNavigate,
    };
  }

  const samplePage: ConversationSearchPage = {
    items: [
      { topicId: "topic-a", topicTitle: "照明方案", kind: "message", messageId: 12, excerpt: "调整灯光色温" },
      { topicId: "topic-b", topicTitle: "卧室设计", kind: "topic", excerpt: "灯光" },
    ],
  };

  it("opens the top match on Enter when results are ready, and skips while loading or composing", () => {
    const ready = renderWithState({ page: samplePage, loading: false });

    // IME composing must never navigate
    ready.searchInput.props.onKeyDown?.(makeKeyEvent({ isComposing: true }));
    ready.searchInput.props.onKeyDown?.(makeKeyEvent({ keyCode: 229 }));
    ready.searchInput.props.onCompositionStart?.({} as never);
    ready.searchInput.props.onKeyDown?.(makeKeyEvent());
    ready.searchInput.props.onCompositionEnd?.({} as never);
    expect(ready.onNavigate).not.toHaveBeenCalled();

    // Enter navigates to top match
    const enterEvent = makeKeyEvent();
    ready.searchInput.props.onKeyDown?.(enterEvent);
    expect(enterEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(ready.onOpenChange).toHaveBeenCalledWith(false);
    expect(ready.onNavigate).toHaveBeenCalledWith({ topicId: "topic-a", messageId: 12 });

    // Loading state suppresses Enter
    const stillLoading = renderWithState({ page: samplePage, loading: true });
    stillLoading.searchInput.props.onKeyDown?.(makeKeyEvent());
    expect(stillLoading.onNavigate).not.toHaveBeenCalled();

    // Empty state suppresses Enter (no fake recent topics rendered)
    const empty = renderWithState({ query: "", page: { items: [] }, loading: false });
    expect(empty.listBox).toBeUndefined();
    empty.searchInput.props.onKeyDown?.(makeKeyEvent());
    expect(empty.onNavigate).not.toHaveBeenCalled();
  });

  it("moves focus from the search input into the first ListBox option on ArrowDown", () => {
    const ready = renderWithState({ page: samplePage, loading: false });
    const firstOption = { focus: vi.fn() };
    ready.resultsListRef.current = {
      querySelector: vi.fn((selector: string) => (selector === '[role="option"]' ? firstOption : null)),
    };

    const arrowEvent = makeKeyEvent({ key: "ArrowDown", keyCode: 40 });
    ready.searchInput.props.onKeyDown?.(arrowEvent);
    expect(arrowEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(firstOption.focus).toHaveBeenCalledTimes(1);
  });

  it("visually distinguishes the active search scope with secondary vs ghost HeroUI button variants", () => {
    const allScope = renderWithState({ currentOnly: false });
    const allBtn = allScope.buttons.find((button) => button.props.children === "全部对话")!;
    const currentBtn = allScope.buttons.find((button) => button.props.children === "当前对话")!;
    expect(allBtn.props["aria-pressed"]).toBe(true);
    expect(allBtn.props.variant).toBe("secondary");
    expect(currentBtn.props["aria-pressed"]).toBe(false);
    expect(currentBtn.props.variant).toBe("ghost");

    const currentScope = renderWithState({ currentOnly: true });
    const allBtnInactive = currentScope.buttons.find((button) => button.props.children === "全部对话")!;
    const currentBtnActive = currentScope.buttons.find((button) => button.props.children === "当前对话")!;
    expect(allBtnInactive.props["aria-pressed"]).toBe(false);
    expect(allBtnInactive.props.variant).toBe("ghost");
    expect(currentBtnActive.props["aria-pressed"]).toBe(true);
    expect(currentBtnActive.props.variant).toBe("secondary");
  });
});
