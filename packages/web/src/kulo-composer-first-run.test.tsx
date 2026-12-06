import { isValidElement, type ComponentProps } from "react";
import { TextArea } from "@heroui/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findElements, findElementsWhere, renderWithHooks, resetReactHarness } from "../test/helpers/react-harness";
import { focusComposerIfUnblocked } from "./features/shell/use-conversation-state";
import { KuloComposer, type DraftAttachment } from "./kulo-composer";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("react-aria", () => ({ useFocusRing: () => ({ focusProps: {}, isFocusVisible: false }) }));
vi.mock("./kulo-appearance", () => ({ useKuloAppearance: () => ({ chatFontSize: 15 }) }));
vi.mock("./features/chat/voice-recorder", () => ({
  MicrophoneGlyph: () => null, RecordingStopGlyph: () => null, RecordingWaveform: () => null,
  useVoiceRecorder: () => ({ phase: "idle", duration: 0, levels: [], canRetry: false, permissionRequired: false, start: () => {}, stop: () => {}, discard: () => {}, retry: () => {} }),
}));

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const enter = (x: { keyCode?: number; isComposing?: boolean } = {}) => ({
  key: "Enter", keyCode: x.keyCode ?? 13, nativeEvent: { isComposing: !!x.isComposing }, preventDefault: vi.fn(),
  currentTarget: { value: "", selectionStart: 0, selectionEnd: 0, setSelectionRange: vi.fn() },
});
let rafs: FrameRequestCallback[] = [];
const flushRaf = () => rafs.splice(0).forEach((cb) => cb(0));
const setOverlay = (open: boolean) => vi.stubGlobal("document", { querySelectorAll: () => (open ? [{ closest: () => null }] : []) });
beforeEach(() => {
  rafs = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafs.push(cb));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("getComputedStyle", () => ({ minHeight: "36px", maxHeight: "200px", borderTopWidth: "0", borderBottomWidth: "0", display: "block", visibility: "visible" }));
  resetReactHarness();
});
afterEach(() => {
  resetReactHarness();
  vi.unstubAllGlobals();
});
function renderC(opts: Partial<ComponentProps<typeof KuloComposer>> = {}) {
  resetReactHarness();
  const [onConfigure, onSubmit, onDraftTextChange] = [vi.fn(), vi.fn(), vi.fn()];
  const tree = renderWithHooks(() => KuloComposer({
    draftText: "", attachments: [], onEnqueueFiles: vi.fn(), onRemoveAttachment: vi.fn(),
    connected: true, onConfigure, onSubmit, onDraftTextChange, ...opts,
  }));
  return { tree, ta: findElements<ComponentProps<typeof TextArea>>(tree, TextArea)[0]!, onConfigure, onSubmit, onDraftTextChange };
}

it("first-run Enter opens config and respects IME/deviceJoin", () => {
  const att: DraftAttachment = { localId: "a1", status: "uploading", name: "a.pdf", mimeType: "application/pdf", size: 9, kind: "file" };
  const join = { phase: "preview", preview: "kulo-join://abc", sameHost: false, cancel: vi.fn(), confirmStop: vi.fn() } as never;
  const cases: Array<[Partial<ComponentProps<typeof KuloComposer>>, number[]]> = [
    [{ draftText: "总结" }, [1, 1, 0, 0]], [{ attachments: [att] }, [1, 1, 0, 0]],
    [{ draftText: "   " }, [1, 0, 0, 0]], [{ draftText: "kulo-join://abc", deviceJoin: join }, [1, 0, 1, 0]],
  ];
  for (const [opts, want] of cases) {
    const r = renderC(opts);
    const ev = enter();
    r.ta.props.onKeyDown?.(ev as never);
    eq([ev.preventDefault, r.onConfigure, r.onSubmit, r.onDraftTextChange].map((f) => f.mock.calls.length), want);
  }
  const ime = renderC({ draftText: "你好" });
  for (const ev of [enter({ isComposing: true }), enter({ keyCode: 229 })]) ime.ta.props.onKeyDown?.(ev as never);
  expect(ime.onConfigure).not.toHaveBeenCalled();
});

it.each([false, true])("M11 Stop restores focus when unblocked (overlay=%s)", (blocked) => {
  setOverlay(blocked);
  const [focus, onAbort] = [vi.fn(), vi.fn()];
  const textareaRef = { current: { focus, style: { height: "" }, value: "", scrollHeight: 0, clientWidth: 0 } as unknown as HTMLTextAreaElement };
  const { tree } = renderC({ busy: true, onAbort, onConfigure: undefined, textareaRef });
  findElementsWhere<{ "data-composer-action"?: string; onPress?: () => void }>(tree, (el) => el.props["data-composer-action"] === "stop")[0]!.props.onPress?.();
  flushRaf();
  expect(onAbort).toHaveBeenCalledTimes(1);
  eq(focus.mock.calls, blocked ? [] : [[{ preventScroll: true }]]);
});

it("M11 focusComposerIfUnblocked focuses via rAF if unblocked", () => {
  const focus = vi.fn();
  const ref = { current: { focus } as unknown as HTMLTextAreaElement };
  setOverlay(false);
  focusComposerIfUnblocked(ref);
  expect(focus).not.toHaveBeenCalled();
  flushRaf();
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  focus.mockClear();
  for (const mid of [false, true]) {
    setOverlay(!mid);
    focusComposerIfUnblocked(ref);
    if (mid) setOverlay(true);
    flushRaf();
  }
  expect(focus).not.toHaveBeenCalled();
});
