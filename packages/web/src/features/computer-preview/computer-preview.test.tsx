import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { Button, Input, Modal, TextArea, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerPreviewInputEvent, ComputerPreviewSessionView } from "@kulo/protocol";
import { eq, fakeDocumentCapture, fakeKeyEvent, is, len, makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import * as rh from "../../../test/helpers/react-harness";
import { has, ssr } from "../../../test/helpers/ssr-harness";
import { ModalFooterComposer, type ModalFooterComposerTarget } from "../chat/modal-footer-composer";
import { ConversationComputerPreview } from "./conversation-computer-preview";
import {
  ComputerPreviewModal, RemoteInputTracker,
  buildComputerPreviewTarget, formatModalSessionLabels, sendPreviewTextChunks, type ComputerPreviewActions,
} from "./computer-preview";
import { EMPTY_PREVIEW_STATE, type ComputerPreviewState } from "./preview-client";

void isValidElement;
const scoped = vi.hoisted(() => ({ current: undefined as ReturnType<typeof rh.createScopedReactHarness> | undefined }));
vi.mock("react", async (orig) => {
  const { createScopedReactHarness } = await import("../../../test/helpers/react-harness");
  scoped.current ??= createScopedReactHarness();
  return scoped.current.mockReact(await orig<typeof import("react")>());
});

const desktopSession: ComputerPreviewSessionView = {
  id: "desktop-1", topicId: "topic-a", tool: "desktop", name: "desktop", envId: "local", deviceName: "Mac",
  state: "ready", interactive: false, title: "更新文档", app: "TextEdit", ownerTicketId: "ticket-1", ticketId: "ticket-1",
};
const browserSession: ComputerPreviewSessionView = {
  id: "browser-2", topicId: "topic-a", tool: "browser", name: "main", envId: "remote", deviceName: "Macmini",
  state: "ready", interactive: true, mode: "managed", profile: "persistent",
  url: "https://bilibili.com/video/1", title: "搜索 B 站视频",
};
const liveChromeSession: ComputerPreviewSessionView = {
  id: "browser-live", topicId: "topic-a", tool: "browser", name: "live", envId: "macbook", deviceName: "MacBook Pro",
  state: "ready", interactive: true, mode: "live", profile: "user",
  url: "https://docs.example.com/guide", title: "Docs",
};
const baseState: ComputerPreviewState = {
  ...EMPTY_PREVIEW_STATE, connection: "connected", selectedId: "desktop-1", activeTicketId: "ticket-1",
  selectedByTicket: { "ticket-1": "desktop-1" }, sessions: [desktopSession],
  displays: { "desktop-1": { state: "live", imageUrl: "blob:preview", capturedAt: 1 } },
};
const client: ComputerPreviewActions = {
  setCollapsed: vi.fn(), setExpanded: vi.fn(), expandTicket: vi.fn(), collapseTicket: vi.fn(),
  openModal: vi.fn(), closeModal: vi.fn(), select: vi.fn(), stopTask: vi.fn(), closeSurface: vi.fn(),
  retry: vi.fn(), frameFailed: vi.fn(), setQuality: vi.fn(),
};
const noopAsync = async () => {};
const renderPreview = (value: ComputerPreviewState, connected = true) =>
  ssr(<ConversationComputerPreview state={value} client={client} connected={connected} onStop={noopAsync} />);
const mkTicket = (id: string, title: string, originTopicId?: string) =>
  makeTicket({
    id, title, role: "developer", roleLabel: "开发智能体", workspaceDir: "/project",
    ...(originTopicId ? { originTopicId } : {}), startedRunningAt: Date.now(), accumulatedRunningMs: 0,
  });
const pressBtn = (tree: ReactNode, label: string) =>
  rh.findElementsWhere<ComponentProps<typeof Button>>(tree, (el) => el.type === Button && rh.visibleText(el.props.children as ReactNode).includes(label))[0]!.props.onPress?.({} as never);
const renderStateful = (el: React.ReactElement) => scoped.current!.renderTree(el, (fn) =>
  fn === ComputerPreviewModal || (fn as unknown) === ModalFooterComposer || fn.name === "PreviewViewport" || fn.name === "PreviewSendTextPopover" || fn.name === "SmBtn" || fn.name === "StatusAlert");

beforeEach(() => scoped.current?.reset());
afterEach(() => {
  scoped.current?.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("conversation operation preview", () => {
  it("renders concise surface identity, live badge, URL host, and hides image when collapsed or disconnected", () => {
    expect(renderPreview(EMPTY_PREVIEW_STATE)).toBe("");
    expect(renderPreview(baseState, false)).toBe("");
    const html = renderPreview(baseState);
    has(html, [
      'aria-label="设备操作预览：更新文档"', 'aria-label="停止任务：更新文档"', 'aria-label="放大操作预览：更新文档"',
      'aria-label="收起操作预览：更新文档"', "Mac · desktop", "TextEdit", 'alt="应用窗口截图"', 'src="blob:preview"',
    ], ["kulo-task-card", "kulo-computer-preview-sessions", "操作截图", "接管"]);
    expect(html).not.toMatch(/role="dialog"|aria-modal|autofocus|aria-live/);

    const liveHtml = renderPreview({
      ...baseState, selectedId: liveChromeSession.id, sessions: [liveChromeSession],
      displays: { [liveChromeSession.id]: { state: "live", imageUrl: "blob:live", capturedAt: 1 } },
    });
    has(liveHtml, ["MacBook Pro · live", "你的 Chrome", "docs.example.com", "放大操作预览：Docs", "断开浏览器：Docs"], ["停止任务", "接管"]);

    const collapsed = renderPreview({ ...baseState, collapsed: true });
    has(collapsed, ['aria-label="展开操作预览：更新文档"', 'aria-expanded="false"', 'aria-label="停止任务：更新文档"'],
      ["blob:preview", "<img"]);
    expect(collapsed).toMatch(/<div[^>]*hidden=""/);
    has(renderPreview({ ...baseState, collapsed: true, stops: { "ticket-1": { pending: false, error: "停止请求未确认" } } }),
      ['role="alert"', "停止请求未确认", "重试"]);
  });

  it("keeps recovery and permission controls specific to the selected tool", () => {
    has(renderPreview({ ...baseState, displays: { "desktop-1": { state: "unavailable", permissionRequired: "screen", message: "需要录屏权限才能预览窗口" } } }),
      ['aria-label="检查Mac的系统权限"', "检查权限", "需要录屏权限才能预览窗口", "重新连接"]);
    has(renderPreview({ ...baseState, selectedId: browserSession.id, sessions: [browserSession], displays: { "browser-2": { state: "unavailable" } } }),
      ["Macmini · main", "bilibili.com", "放大操作预览", "关闭画面", "重新连接"], ["检查权限", "停止任务", "TextEdit", "blob:preview"]);
  });

  it("surfaces userRequest, auto-expands when collapsed, submits completion, and wires closeSurface vs stopTask", async () => {
    const controls: ComputerPreviewActions = {
      ...client, setCollapsed: vi.fn(), openModal: vi.fn(), stopTask: vi.fn(), closeSurface: vi.fn(),
    };
    const onCompleteUserRequest = vi.fn(async () => ({ ok: true }));
    const onCloseSurface = vi.fn(async () => ({ ok: true }));
    const waiting: ComputerPreviewSessionView = {
      ...browserSession,
      userRequest: { reason: "请扫码登录", at: 9001, requestedBy: { scope: "main" } },
    };
    const state = { ...baseState, sessions: [desktopSession, waiting] };
    // Unified 放大 button, no 接管 branching, highlights reason + primary 完成 button
    has(renderPreview(state), ["Macmini · main", "2 个画面", "请扫码登录", "完成", "放大操作预览"], ["接管", "blob:preview"]);

    const render = (value: ComputerPreviewState) => scoped.current!.renderTree(
      <ConversationComputerPreview
        state={value} client={controls} connected onStop={noopAsync}
        onCompleteUserRequest={onCompleteUserRequest} onCloseSurface={onCloseSurface}
      />,
      (fn) => fn === ConversationComputerPreview || fn.name === "TipBtn" || fn.name === "SmBtn" || fn.name === "FbRow",
    );

    // Auto-expands if collapsed when userRequest is present
    render({ ...state, collapsed: true });
    expect(controls.setCollapsed).toHaveBeenCalledWith(false);

    const tree = render(state);
    rh.pressButton(tree, "收起操作预览：搜索 B 站视频", Button);
    expect(controls.setCollapsed).toHaveBeenCalledWith(true);
    expect(controls.stopTask).not.toHaveBeenCalled();

    rh.pressButton(tree, "放大操作预览：搜索 B 站视频", Button);
    expect(controls.openModal).toHaveBeenCalledWith("browser-2");

    await rh.pressButton(tree, "完成操作：搜索 B 站视频", Button);
    expect(onCompleteUserRequest).toHaveBeenCalledWith("browser-2", "topic-a");

    // Topic-scoped browser closes surface via closeSurface instead of stopTask
    rh.pressButton(tree, "关闭画面：搜索 B 站视频", Button);
    expect(controls.closeSurface).toHaveBeenCalledWith(onCloseSurface, "browser-2");
    expect(controls.stopTask).not.toHaveBeenCalled();

    // Worker-owned desktop stops task via stopTask
    rh.pressButton(render(baseState), "停止任务：更新文档", Button);
    expect(controls.stopTask).toHaveBeenCalledWith(noopAsync, "ticket-1");
  });

  it("keeps the modal closed until requested and distinguishes repeated labels", () => {
    has(ssr(<ComputerPreviewModal state={baseState} client={client} connected onStop={noopAsync} />), [], ["关闭放大预览"]);
    const labels = formatModalSessionLabels([
      { ...browserSession, id: "browser-mbp", deviceName: "MacBook Pro" },
      { ...liveChromeSession, id: "live-mbp", deviceName: "MacBook Pro" },
      { ...desktopSession, id: "calc-mbp", deviceName: "MacBook Pro", app: "Calculator" },
      { ...desktopSession, id: "calc-mini", ownerTicketId: "ticket-2", ticketId: "ticket-2", deviceName: "MacMini", app: "Calculator" },
    ], (zh) => zh);
    eq(
      [labels.get("browser-mbp"), labels.get("live-mbp"), labels.get("calc-mbp"), labels.get("calc-mini")],
      ["浏览器", "你的 Chrome", "Calculator · MacBook Pro", "Calculator · MacMini"],
    );
  });
});

describe("ComputerPreviewModal interactive input, IME/paste, read-only gating, and userRequest", () => {
  const topics = [
    makeTopic({ id: "topic-a", title: "主题 A", conversationId: 101 }),
    makeTopic({ id: "topic-b", title: "主题 B", conversationId: 202 }),
  ];

  it("freezes topic surface target snapshot and routes footer composer to onSendToTopic after switch", async () => {
    const chatSession: ComputerPreviewSessionView = {
      id: "chat-sess-1", topicId: "topic-a", tool: "browser", name: "main", envId: "local",
      deviceName: "Mac", state: "ready", interactive: true, mode: "managed", title: "主对话浏览器",
    };
    const previewState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", expanded: true, selectedId: chatSession.id,
      activeTicketId: "topic:topic-a", selectedByTicket: { "topic:topic-a": chatSession.id },
      sessions: [chatSession],
      displays: { [chatSession.id]: { state: "live", imageUrl: "blob:chat", capturedAt: 1 } },
    };
    const target = buildComputerPreviewTarget(chatSession, { topics, fallbackTopicId: "topic-b", fallbackConversationId: 202 });
    eq(target, { targetKind: "chat_preview", topicId: "topic-a", conversationId: 101, previewSessionId: "chat-sess-1" } satisfies ModalFooterComposerTarget);

    const onSendToTopic = vi.fn(noopAsync), onSteerTicket = vi.fn(noopAsync);
    const render = (activeTopicId: string, activeConversationId: number) => renderStateful(
      <ComputerPreviewModal state={previewState} client={client} connected onStop={noopAsync}
        activeTopicId={activeTopicId} activeConversationId={activeConversationId} topics={topics} tickets={[]}
        onSendToTopic={onSendToTopic} onSteerTicket={onSteerTicket} />,
    );
    let tree = render("topic-a", 101);
    tree = render("topic-b", 202);
    pressBtn(tree, "发指令…");
    tree = render("topic-b", 202);
    rh.findElements<ComponentProps<typeof TextField>>(tree, TextField)[0]!.props.onChange?.("帮我切换到订单页");
    tree = render("topic-b", 202);
    await pressBtn(tree, "发送");
    expect(onSendToTopic).toHaveBeenCalledWith(target, "帮我切换到订单页");
    expect(onSteerTicket).not.toHaveBeenCalled();
  });

  it("hides interactive input layer and Send Text toolbar when session.interactive is false", () => {
    const readOnlyBrowser: ComputerPreviewSessionView = { ...browserSession, interactive: false };
    const roState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", expanded: true, selectedId: readOnlyBrowser.id,
      activeTicketId: "topic:topic-a", selectedByTicket: { "topic:topic-a": readOnlyBrowser.id },
      sessions: [readOnlyBrowser],
      displays: { [readOnlyBrowser.id]: { state: "live", imageUrl: "blob:ro", capturedAt: 1, deviceWidth: 1280, deviceHeight: 800 } },
    };
    const sendInput = vi.fn(() => true);
    const tree = renderStateful(
      <ComputerPreviewModal state={roState} client={{ ...client, sendInput }} connected onStop={noopAsync} topics={topics} tickets={[]} />,
    );
    const stage = rh.findElementsWhere(tree, (el) => el.type === "div" && String(el.props.className).includes("kulo-computer-preview-modal-stage"))[0]!;
    is(stage.props["data-interactive"], undefined);
    is(stage.props.onPointerDown, undefined);
    is(stage.props.onKeyDown, undefined);
    is(stage.props.onCompositionEnd, undefined);
    is(stage.props.onPaste, undefined);
    expect(rh.visibleText(tree)).toContain("只读画面");
    expect(rh.findElementsWhere(tree, (el) => el.props["aria-label"] === "发送文本")).toHaveLength(0);
  });

  it("enables direct interaction without handoff, supports IME compositionend & paste, shows idle-fading control indicator, and completes userRequest", async () => {
    vi.useFakeTimers();
    const docCap = fakeDocumentCapture();
    vi.stubGlobal("document", docCap);
    const sentInputs: ComputerPreviewInputEvent[] = [], closeModal = vi.fn();
    const interactiveClient: ComputerPreviewActions = {
      ...client,
      closeModal,
      sendInput: vi.fn((_id, ev) => {
        sentInputs.push(ev);
        return true;
      }),
    };
    const activeBrowser: ComputerPreviewSessionView = {
      ...browserSession, id: "direct-browser", ownerTicketId: "ticket-2", ticketId: "ticket-2",
      userRequest: { reason: "请完成短信验证登录", at: 5000, requestedBy: { scope: "worker", ticketId: "ticket-2" } },
    };
    const modalState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", expanded: true, selectedId: activeBrowser.id,
      activeTicketId: "ticket-2", selectedByTicket: { "ticket-2": activeBrowser.id },
      sessions: [activeBrowser],
      displays: { [activeBrowser.id]: { state: "live", imageUrl: "blob:live", capturedAt: 1, deviceWidth: 1000, deviceHeight: 500 } },
    };
    const onSteerTicket = vi.fn(noopAsync);
    const onCompleteUserRequest = vi.fn(async () => ({ ok: true }));
    const mockStageFocus = vi.fn();
    const mockStageEl = { focus: mockStageFocus } as unknown as HTMLDivElement;
    const mockImgEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }), naturalWidth: 1000, naturalHeight: 500,
    } as unknown as HTMLImageElement;

    const renderModal = () => {
      const tree = renderStateful(
        <ComputerPreviewModal
          state={modalState} client={interactiveClient} connected onStop={noopAsync}
          activeTopicId="topic-a" activeConversationId={101} topics={topics}
          tickets={[mkTicket("ticket-2", "搜索 B 站视频", "topic-a")]}
          onSteerTicket={onSteerTicket} onCompleteUserRequest={onCompleteUserRequest}
        />,
      );
      const stage = rh.findElementsWhere(tree, (el) => el.type === "div" && String(el.props.className).includes("kulo-computer-preview-modal-stage"))[0]!;
      const img = rh.findElementsWhere(tree, (el) => el.type === "img" && String(el.props.className).includes("kulo-computer-preview-image"))[0]!;
      if (stage.props.ref) (stage.props.ref as { current: HTMLDivElement | null }).current = mockStageEl;
      if (img.props.ref) (img.props.ref as { current: HTMLImageElement | null }).current = mockImgEl;
      return { tree, stage };
    };

    let { tree, stage } = renderModal();
    is(stage.props["data-interactive"], true);

    const keyEv = (key: string, code: string, keyCode: number, metaKey = false, isComposing = false) =>
      fakeKeyEvent({ key, code, keyCode, metaKey, isComposing });

    // Direct pointer click & keyboard input work with NO handoff
    (stage.props.onPointerDown as (e: unknown) => void)({ clientX: 250, clientY: 125, button: 0, detail: 1, pointerType: "mouse", pointerId: 1 });
    (stage.props.onKeyDown as (e: unknown) => void)(keyEv("a", "KeyA", 65));
    eq(sentInputs.map((ev) => ("eventType" in ev ? ev.eventType : ev.type)), ["mousePressed", "keyDown"]);

    // Restrained single-line control status appears while user interacts and fades back after idle
    ({ tree, stage } = renderModal());
    expect(rh.visibleText(tree)).toContain("你正在操作");
    vi.advanceTimersByTime(4000);
    ({ tree, stage } = renderModal());
    expect(rh.visibleText(tree)).not.toContain("你正在操作");
    expect(rh.visibleText(tree)).toContain("实时画面");

    // Chinese IME composition: keys during isComposing do NOT double-fire; compositionend sends input_text
    sentInputs.length = 0;
    (stage.props.onCompositionStart as () => void)();
    (stage.props.onKeyDown as (e: unknown) => void)(keyEv("n", "KeyN", 229, false, true));
    (stage.props.onKeyDown as (e: unknown) => void)(keyEv("i", "KeyI", 73, false, false));
    len(sentInputs, 0);
    (stage.props.onCompositionEnd as (e: unknown) => void)({ data: "你好世界" });
    eq(sentInputs, [{ type: "input_text", text: "你好世界" }]);

    // Paste shortcut does NOT preventDefault on keyDown; onPaste sends input_text and prevents default
    sentInputs.length = 0;
    const pasteKey = keyEv("v", "KeyV", 86, true);
    (stage.props.onKeyDown as (e: unknown) => void)(pasteKey);
    expect(pasteKey.preventDefault).not.toHaveBeenCalled();
    len(sentInputs, 0);
    const pasteEv = { preventDefault: vi.fn(), clipboardData: { getData: () => "粘贴文本 123" } };
    (stage.props.onPaste as (e: unknown) => void)(pasteEv);
    expect(pasteEv.preventDefault).toHaveBeenCalledTimes(1);
    eq(sentInputs, [{ type: "input_text", text: "粘贴文本 123" }]);

    // Send Text popover input works for passwords/long text
    const sendTextFields = rh.findElements<ComponentProps<typeof TextField>>(tree, TextField);
    sendTextFields[0]!.props.onChange?.("secret-otp-42");
    ({ tree } = renderModal());
    sentInputs.length = 0;
    const sendInputEl = rh.findElements<ComponentProps<typeof Input>>(tree, Input)[0]!;
    sendInputEl.props.onKeyDown?.(fakeKeyEvent({ key: "Enter", code: "Enter", keyCode: 13 }) as never);
    eq(sentInputs, [{ type: "input_text", text: "secret-otp-42" }]);

    // Opening footer composer flushes held inputs and suspends remote keyboard; Esc restores stage focus
    sentInputs.length = 0;
    pressBtn(tree, "发指令…");
    eq(sentInputs, [
      expect.objectContaining({ type: "input_mouse", eventType: "mouseReleased", x: 250, y: 125, button: "left" }),
      expect.objectContaining({ type: "input_keyboard", eventType: "keyUp", key: "a", code: "KeyA" }),
    ]);

    ({ tree, stage } = renderModal());
    is(rh.findElements<ComponentProps<typeof Modal.Backdrop>>(tree, Modal.Backdrop)[0]!.props.isKeyboardDismissDisabled, true);
    is(stage.props.onKeyDown, undefined);
    is(stage.props["data-keyboard-suspended"], true);

    const esc = docCap.dispatch("Escape");
    ({ tree, stage } = renderModal());
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(closeModal).not.toHaveBeenCalled();
    expect(mockStageFocus).toHaveBeenCalledWith({ preventScroll: true });
    is(rh.findElements<ComponentProps<typeof Modal.Backdrop>>(tree, Modal.Backdrop)[0]!.props.isKeyboardDismissDisabled, false);
    is(typeof stage.props.onKeyDown, "function");

    // Clicking primary 完成 button on userRequest banner submits completion
    expect(rh.visibleText(tree)).toContain("请完成短信验证登录");
    await pressBtn(tree, "完成");
    expect(onCompleteUserRequest).toHaveBeenCalledWith("direct-browser", "topic-a");

    // Chunking helper splits >512 char text and strips null bytes safely
    const chunks: string[] = [];
    is(sendPreviewTextChunks((ev) => (ev.type === "input_text" && chunks.push(ev.text), true), `${"汉".repeat(600)}\0!`), true);
    eq([chunks.length, chunks[0]!.length, chunks[1]!.length], [2, 512, 89]);

    const tracker = new RemoteInputTracker();
    tracker.recordTouchStart(7, 10, 20);
    tracker.recordTouchMove(7, 50, 60);
    tracker.recordMouseDown("left", 100, 100);
    tracker.recordMouseMove(140, 180);
    tracker.recordKeyDown("Shift", "ShiftLeft", 16);
    is(tracker.hasHeldInputs(), true);
    const flushed: ComputerPreviewInputEvent[] = [];
    is(tracker.flush((ev) => {
      flushed.push(ev);
      return true;
    }), 3);
    is(tracker.hasHeldInputs(), false);
    eq(flushed, [
      { type: "input_touch", eventType: "touchEnd", touchPoints: [{ x: 50, y: 60, id: 7 }] },
      { type: "input_mouse", eventType: "mouseReleased", x: 140, y: 180, button: "left", clickCount: 1, modifiers: 0 },
      { type: "input_keyboard", eventType: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, modifiers: 0 },
    ]);
  });
});
