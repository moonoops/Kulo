import { isValidElement, type ComponentProps, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { TextArea } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketRecord } from "@kulo/protocol";
import { KuloTaskProjection } from "../../kulo-tasks";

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
  translate: (zh: string) => zh,
  getLanguage: () => "zh-CN",
}));

vi.mock("./use-task-clock", () => ({
  useTaskClock: () => 10_000,
}));

const blockedTicket: TicketRecord = {
  id: "blocked-task",
  commandId: "cmd-1",
  title: "确认端口选择",
  goal: "处理端口冲突",
  scope: "端口配置",
  role: "coder",
  status: "blocked",
  envId: "env-1",
  workspaceDir: "/workspace",
  workerConversationId: 1,
  runEpoch: 1,
  createdAt: 1,
  updatedAt: 2,
  waiting: { reason: "user", since: 2, detail: "是否继续复用端口 8888？" },
};

function findTextArea(tree: ReactNode): ReactElement<ComponentProps<typeof TextArea>> {
  let found: ReactElement<ComponentProps<typeof TextArea>> | undefined;
  const visit = (node: ReactNode) => {
    if (found) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isValidElement<{ children?: ReactNode }>(node)) return;
    if (node.type === TextArea) {
      found = node as ReactElement<ComponentProps<typeof TextArea>>;
      return;
    }
    visit(node.props.children);
  };
  visit(tree);
  if (!found) throw new Error("Blocker TextArea not found");
  return found;
}

function makeKeyEvent(overrides: Partial<KeyboardEvent<HTMLTextAreaElement>> & { isComposing?: boolean } = {}) {
  const { isComposing = false, ...rest } = overrides;
  return {
    key: "Enter",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    keyCode: 13,
    nativeEvent: { isComposing },
    preventDefault: vi.fn(),
    ...rest,
  } as unknown as KeyboardEvent<HTMLTextAreaElement>;
}

describe("KuloTaskProjection blocker Cmd/Ctrl+Enter submission", () => {
  beforeEach(() => {
    hooks.cells = [];
    hooks.cursor = 0;
  });

  function renderBlocker(onAnswerBlocker = vi.fn(async () => {})) {
    hooks.cursor = 0;
    const tree = KuloTaskProjection({
      detail: {
        ticket: blockedTicket,
        transcript: [],
        live: { busy: false, activeTools: [], queuedCount: 0 },
      },
      roleLabel: "开发者",
      deviceName: "书房 Mac mini",
      onAnswerBlocker,
      onStop: vi.fn(),
      onRetry: vi.fn(async () => {}),
      onArchiveClose: vi.fn(async () => {}),
      onDefer: vi.fn(),
    });
    return { textArea: findTextArea(tree), onAnswerBlocker };
  }

  it("submits on Cmd+Enter and Ctrl+Enter while ignoring plain Enter and IME composition", async () => {
    const onAnswerBlocker = vi.fn(async () => {});
    const initial = renderBlocker(onAnswerBlocker);
    initial.textArea.props.onChange?.({ target: { value: "继续使用 8888" } } as unknown as Parameters<NonNullable<ComponentProps<typeof TextArea>["onChange"]>>[0]);

    const typed = renderBlocker(onAnswerBlocker);

    // Plain Enter does not submit
    const plainEnter = makeKeyEvent();
    typed.textArea.props.onKeyDown?.(plainEnter);
    expect(plainEnter.preventDefault).not.toHaveBeenCalled();
    expect(onAnswerBlocker).not.toHaveBeenCalled();

    // IME composing Enter does not submit
    typed.textArea.props.onKeyDown?.(makeKeyEvent({ metaKey: true, isComposing: true }));
    typed.textArea.props.onKeyDown?.(makeKeyEvent({ ctrlKey: true, keyCode: 229 }));
    typed.textArea.props.onCompositionStart?.({} as never);
    typed.textArea.props.onKeyDown?.(makeKeyEvent({ metaKey: true }));
    typed.textArea.props.onCompositionEnd?.({} as never);
    expect(onAnswerBlocker).not.toHaveBeenCalled();

    // Cmd+Enter submits cleanly
    const cmdEnter = makeKeyEvent({ metaKey: true });
    typed.textArea.props.onKeyDown?.(cmdEnter);
    await Promise.resolve();
    expect(cmdEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(onAnswerBlocker).toHaveBeenCalledWith(
      "blocked-task",
      "继续使用 8888",
      expect.any(String),
      undefined,
    );

    // Ctrl+Enter submits on a fresh instance
    hooks.cells = [];
    hooks.cursor = 0;
    const onCtrlAnswer = vi.fn(async () => {});
    renderBlocker(onCtrlAnswer).textArea.props.onChange?.({ target: { value: "换用 8889" } } as unknown as Parameters<NonNullable<ComponentProps<typeof TextArea>["onChange"]>>[0]);
    const ctrlEvent = makeKeyEvent({ ctrlKey: true });
    renderBlocker(onCtrlAnswer).textArea.props.onKeyDown?.(ctrlEvent);
    await Promise.resolve();
    expect(ctrlEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCtrlAnswer).toHaveBeenCalledWith(
      "blocked-task",
      "换用 8889",
      expect.any(String),
      undefined,
    );
  });
});
