import { isValidElement, type ComponentProps, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { Input } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicSummary } from "@kulo/protocol";
import { TopicRow } from "./topic-row";

const hooks = vi.hoisted(() => ({ cells: [] as unknown[], cursor: 0 }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    memo: (component: unknown) => component,
    useId: () => "topic-row-status",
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
    useLayoutEffect: () => {},
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

function findInput(tree: ReactNode): ReactElement<ComponentProps<typeof Input>> | undefined {
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const hit = findInput(item);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode }>(tree)) return undefined;
  if (tree.type === Input) return tree as ReactElement<ComponentProps<typeof Input>>;
  return findInput(tree.props.children);
}

function makeKeyEvent(overrides: Partial<KeyboardEvent<HTMLInputElement>> & { isComposing?: boolean } = {}) {
  const { isComposing = false, ...rest } = overrides;
  return {
    key: "Escape",
    keyCode: 27,
    nativeEvent: { isComposing },
    stopPropagation: vi.fn(),
    preventDefault: vi.fn(),
    ...rest,
  } as unknown as KeyboardEvent<HTMLInputElement>;
}

const sampleTopic: TopicSummary = {
  id: "topic-ime",
  conversationId: 2,
  title: "原话题名",
  createdAt: 1,
  updatedAt: 2,
};

describe("TopicRow inline rename IME guard", () => {
  beforeEach(() => {
    hooks.cells = [];
    hooks.cursor = 0;
  });

  function renderRenaming(onPatch = vi.fn()) {
    // State slots: 0: renaming, 1: menuOpen, 2: renameText
    // Ref slots: 3: inputRef, 4: selectionRef, 5: restoreSelectionFocus, 6: renameComposingRef
    if (hooks.cells.length === 0) {
      hooks.cells = [
        true,
        false,
        "新标题草稿",
        { current: null },
        { current: null },
        { current: false },
        { current: false },
      ];
    }
    hooks.cursor = 0;
    const renderFn = TopicRow as unknown as (props: ComponentProps<typeof TopicRow>) => ReactNode;
    const tree = renderFn({
      topic: sampleTopic,
      selected: false,
      attentionCount: 0,
      onSelect: vi.fn(),
      onPatch,
      onRequestDelete: vi.fn(),
    });
    return { input: findInput(tree), onPatch };
  }

  it("ignores both Enter and Escape during Pinyin/CJK IME preedit without aborting rename or discarding draft", () => {
    const onPatch = vi.fn();
    const { input } = renderRenaming(onPatch);
    expect(input).toBeDefined();

    // 1. Escape with nativeEvent.isComposing = true must not abort renaming
    const composingEsc = makeKeyEvent({ key: "Escape", keyCode: 27, isComposing: true });
    input!.props.onKeyDown?.(composingEsc);
    expect(composingEsc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(composingEsc.preventDefault).not.toHaveBeenCalled();
    expect(hooks.cells[0]).toBe(true);

    // 2. Escape & Enter with keyCode 229 must not abort or commit
    input!.props.onKeyDown?.(makeKeyEvent({ key: "Escape", keyCode: 229 }));
    input!.props.onKeyDown?.(makeKeyEvent({ key: "Enter", keyCode: 229 }));
    expect(hooks.cells[0]).toBe(true);
    expect(onPatch).not.toHaveBeenCalled();

    // 3. Escape & Enter between compositionStart and compositionEnd must not abort or commit
    input!.props.onCompositionStart?.({} as never);
    input!.props.onKeyDown?.(makeKeyEvent({ key: "Escape", keyCode: 27 }));
    input!.props.onKeyDown?.(makeKeyEvent({ key: "Enter", keyCode: 13 }));
    expect(hooks.cells[0]).toBe(true);
    expect(onPatch).not.toHaveBeenCalled();

    // 4. After compositionEnd, Enter commits the draft
    input!.props.onCompositionEnd?.({} as never);
    const commitEnter = makeKeyEvent({ key: "Enter", keyCode: 13 });
    input!.props.onKeyDown?.(commitEnter);
    expect(commitEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(hooks.cells[0]).toBe(false);
    expect(onPatch).toHaveBeenCalledWith({ title: "新标题草稿" }, sampleTopic);
  });

  it("cancels inline rename on Escape once IME composition is inactive", () => {
    const onPatch = vi.fn();
    const { input } = renderRenaming(onPatch);
    const esc = makeKeyEvent({ key: "Escape", keyCode: 27 });
    input!.props.onKeyDown?.(esc);

    expect(esc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(hooks.cells[0]).toBe(false);
    expect(onPatch).not.toHaveBeenCalled();
  });
});
