import { isValidElement, type ComponentProps, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { TextArea } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KuloComposer, type DraftAttachment } from "./kulo-composer";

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
    useCallback: (fn: unknown) => fn,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useId: () => "composer-test-id",
  };
});

vi.mock("react-aria", () => ({
  useFocusRing: () => ({ focusProps: {}, isFocusVisible: false }),
}));

vi.mock("./kulo-i18n", () => ({
  useI18n: () => ({ t: (zh: string) => zh, language: "zh-CN" }),
  translate: (zh: string) => zh,
}));

vi.mock("./kulo-appearance", () => ({
  useKuloAppearance: () => ({ chatFontSize: 15 }),
}));

vi.mock("./features/voice/voice-context", () => ({
  useVoiceWorkspace: () => null,
}));

vi.mock("./features/chat/voice-recorder", () => ({
  MicrophoneGlyph: () => null,
  RecordingStopGlyph: () => null,
  RecordingWaveform: () => null,
  useVoiceRecorder: () => ({
    phase: "idle",
    duration: 0,
    levels: [],
    canRetry: false,
    permissionRequired: false,
    start: vi.fn(),
    stop: vi.fn(),
    discard: vi.fn(),
    retry: vi.fn(),
  }),
}));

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
  if (!found) throw new Error("TextArea not found");
  return found;
}

function makeEnterEvent(overrides: Partial<KeyboardEvent<HTMLTextAreaElement>> & { isComposing?: boolean } = {}) {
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
    currentTarget: { value: "", selectionStart: 0, selectionEnd: 0, setSelectionRange: vi.fn() },
    ...rest,
  } as unknown as KeyboardEvent<HTMLTextAreaElement>;
}

describe("KuloComposer first-run Enter handling", () => {
  beforeEach(() => {
    hooks.cells = [];
    hooks.cursor = 0;
  });

  function renderComposer(options: {
    draftText?: string;
    attachments?: DraftAttachment[];
    onConfigure?: () => void;
    onSubmit?: () => void;
    onDraftTextChange?: (next: string) => void;
    deviceJoin?: ComponentProps<typeof KuloComposer>["deviceJoin"];
  } = {}) {
    hooks.cells = [];
    hooks.cursor = 0;
    const onConfigure = options.onConfigure ?? vi.fn();
    const onSubmit = options.onSubmit ?? vi.fn();
    const onDraftTextChange = options.onDraftTextChange ?? vi.fn();
    const tree = KuloComposer({
      draftText: options.draftText ?? "",
      onDraftTextChange,
      attachments: options.attachments ?? [],
      onEnqueueFiles: vi.fn(),
      onRemoveAttachment: vi.fn(),
      onSubmit,
      connected: true,
      onConfigure,
      deviceJoin: options.deviceJoin,
    });
    return { textArea: findTextArea(tree), onConfigure, onSubmit, onDraftTextChange };
  }

  it("opens model configuration on Enter when unconfigured and draft has text, preserving the draft", () => {
    const { textArea, onConfigure, onSubmit, onDraftTextChange } = renderComposer({
      draftText: "帮我总结今天的安排",
    });
    const event = makeEnterEvent();
    textArea.props.onKeyDown?.(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(onConfigure).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onDraftTextChange).not.toHaveBeenCalled();
  });

  it("opens model configuration on Enter when unconfigured and an attachment is present", () => {
    const { textArea, onConfigure, onSubmit } = renderComposer({
      draftText: "",
      attachments: [
        {
          localId: "a1",
          status: "uploading",
          name: "notes.pdf",
          mimeType: "application/pdf",
          size: 1024,
          kind: "file",
        },
      ],
    });
    const event = makeEnterEvent();
    textArea.props.onKeyDown?.(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(onConfigure).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("does not trigger onConfigure on empty Enter", () => {
    const { textArea, onConfigure, onSubmit } = renderComposer({ draftText: "   " });
    const event = makeEnterEvent();
    textArea.props.onKeyDown?.(event);

    expect(onConfigure).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("ignores Enter during IME composition and when deviceJoin is active", () => {
    const { textArea, onConfigure } = renderComposer({ draftText: "你好" });
    textArea.props.onKeyDown?.(makeEnterEvent({ isComposing: true }));
    textArea.props.onKeyDown?.(makeEnterEvent({ keyCode: 229 }));
    expect(onConfigure).not.toHaveBeenCalled();

    const { textArea: joinTextArea, onConfigure: joinConfigure, onSubmit: joinSubmit } = renderComposer({
      draftText: "kulo-join://abc",
      deviceJoin: {
        phase: "preview",
        preview: "kulo-join://abc",
        sameHost: false,
        cancel: vi.fn(),
        confirmStop: vi.fn(),
      } as unknown as ComponentProps<typeof KuloComposer>["deviceJoin"],
    });
    joinTextArea.props.onKeyDown?.(makeEnterEvent());
    expect(joinConfigure).not.toHaveBeenCalled();
    expect(joinSubmit).toHaveBeenCalledTimes(1);
  });
});
