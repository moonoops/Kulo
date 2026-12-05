import fs from "node:fs";
import path from "node:path";
import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Modal } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../kulo-i18n";
import { CodeBlock } from "./code-block";

const hooks = vi.hoisted(() => ({ cells: [] as unknown[], cursor: 0 }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    memo: (component: unknown) => component,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.cells)) hooks.cells[index] = typeof initial === "function" ? initial() : initial;
      return [hooks.cells[index], vi.fn()];
    },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.cells)) hooks.cells[index] = { current: initial };
      return hooks.cells[index];
    },
    useMemo: (factory: () => unknown) => factory(),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

vi.mock("./message-actions", () => ({
  useMessageReply: () => undefined,
}));

vi.mock("./use-content-motion", () => ({
  useContentResize: () => () => {},
}));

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

afterEach(() => {
  hooks.cells = [];
  hooks.cursor = 0;
  setLanguage("zh-CN");
});

describe("CodeBlock expanded modal header layout", () => {
  it("places localized Modal.CloseTrigger inside Modal.Header in both ZH and EN", () => {
    const renderCodeBlock = CodeBlock as unknown as (props: { code: string; language?: string; fileName?: string }) => ReactNode;

    setLanguage("zh-CN");
    const zhTree = renderCodeBlock({ code: "const x = 1;", language: "ts" });
    const zhDialog = findElements<ComponentProps<typeof Modal.Dialog>>(zhTree, Modal.Dialog)[0]!;
    const zhHeader = findElements<ComponentProps<typeof Modal.Header>>(zhDialog, Modal.Header)[0]!;
    const zhHeaderClose = findElements<ComponentProps<typeof Modal.CloseTrigger>>(zhHeader, Modal.CloseTrigger);
    const zhAllClose = findElements<ComponentProps<typeof Modal.CloseTrigger>>(zhDialog, Modal.CloseTrigger);
    expect(zhAllClose).toHaveLength(1);
    expect(zhHeaderClose).toHaveLength(1);
    expect(zhHeaderClose[0]!.props["aria-label"]).toBe("关闭完整代码");

    hooks.cells = [];
    hooks.cursor = 0;
    setLanguage("en");
    const enTree = renderCodeBlock({ code: "const x = 1;", language: "ts" });
    const enHeader = findElements<ComponentProps<typeof Modal.Header>>(enTree, Modal.Header)[0]!;
    const enHeaderClose = findElements<ComponentProps<typeof Modal.CloseTrigger>>(enHeader, Modal.CloseTrigger);
    expect(enHeaderClose).toHaveLength(1);
    expect(enHeaderClose[0]!.props["aria-label"]).toBe("Close full code");
  });

  it("wraps collapsed long code blocks with lh-aligned clipping and readable toolbar wrapping", () => {
    const renderCodeBlock = CodeBlock as unknown as (props: { code: string; language?: string; fileName?: string }) => ReactNode;

    const shortTree = renderCodeBlock({ code: "const a = 1;\nconst b = 2;", language: "typescript" });
    const shortBody = findElements<{ className?: string; "data-collapsed"?: boolean }>(shortTree, "div")
      .find((node) => node.props.className === "kulo-chat-code-body");
    expect(shortBody).toBeDefined();
    expect(shortBody!.props["data-collapsed"]).toBeUndefined();

    hooks.cells = [];
    hooks.cursor = 0;
    const longCode = Array.from({ length: 23 }, (_, index) => `const line_${index + 1} = 'model-selector-tooltip-portal';`).join("\n");
    const longTree = renderCodeBlock({ code: longCode, language: "typescript" });
    const longBody = findElements<{ className?: string; "data-collapsed"?: boolean }>(longTree, "div")
      .find((node) => node.props.className === "kulo-chat-code-body");
    expect(longBody).toBeDefined();
    expect(longBody!.props["data-collapsed"]).toBe(true);

    const chatCss = fs.readFileSync(path.resolve(import.meta.dirname, "chat-content.css"), "utf8");
    expect(chatCss).toContain(".kulo-chat-code-pre[data-collapsed] { max-height: calc(18lh + 12px); overflow-y: hidden; }");
    expect(chatCss).not.toContain("29.7em");
    expect(chatCss).toContain(".kulo-chat-code-body[data-collapsed]::after");
    expect(chatCss).toMatch(/\.kulo-chat-code-toolbar\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(chatCss).toMatch(/\.kulo-chat-code-language\s*\{[^}]*flex:\s*1 1 7\.5rem/);
  });
});
