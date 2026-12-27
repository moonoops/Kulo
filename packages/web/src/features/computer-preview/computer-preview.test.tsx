import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { Button, Modal, TextArea, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerPreviewInputEvent } from "@kulo/protocol";
import { eq, fakeDocumentCapture, fakeKeyEvent, is, len, makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import * as rh from "../../../test/helpers/react-harness";
import { has, ssr } from "../../../test/helpers/ssr-harness";
import { ModalFooterComposer, type ModalFooterComposerTarget } from "../chat/modal-footer-composer";
import { ConversationComputerPreview } from "./conversation-computer-preview";
import {
  ComputerPreviewModal, RemoteInputTracker,
  buildComputerPreviewTarget, formatModalSessionLabels, type ComputerPreviewActions,
} from "./computer-preview";
import { EMPTY_PREVIEW_STATE, type ComputerPreviewState } from "./preview-client";

void isValidElement;
const scoped = vi.hoisted(() => ({ current: undefined as ReturnType<typeof rh.createScopedReactHarness> | undefined }));
vi.mock("react", async (orig) => {
  const { createScopedReactHarness } = await import("../../../test/helpers/react-harness");
  scoped.current ??= createScopedReactHarness();
  return scoped.current.mockReact(await orig<typeof import("react")>());
});

const desktopSession = { id: "desktop-1", ticketId: "ticket-1", tool: "desktop" as const, envId: "local", deviceName: "Mac", title: "更新文档", app: "TextEdit" };
const browserSession = { id: "browser-2", ticketId: "ticket-2", tool: "browser" as const, envId: "remote", deviceName: "Macmini", title: "搜索 B 站视频" };
const baseState: ComputerPreviewState = {
  ...EMPTY_PREVIEW_STATE, connection: "connected", selectedId: "desktop-1", activeTicketId: "ticket-1",
  selectedByTicket: { "ticket-1": "desktop-1" }, sessions: [desktopSession],
  displays: { "desktop-1": { state: "live", imageUrl: "blob:preview", capturedAt: 1 } },
};
const client: ComputerPreviewActions = {
  setCollapsed: vi.fn(), setExpanded: vi.fn(), expandTicket: vi.fn(), collapseTicket: vi.fn(),
  openModal: vi.fn(), closeModal: vi.fn(), select: vi.fn(), stopTask: vi.fn(), retry: vi.fn(), frameFailed: vi.fn(),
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
  fn === ComputerPreviewModal || (fn as unknown) === ModalFooterComposer || fn.name === "PreviewViewport");

beforeEach(() => scoped.current?.reset());
afterEach(() => {
  scoped.current?.reset();
  vi.unstubAllGlobals();
});

describe("conversation operation preview", () => {
  it("uses only the conversation preview and hides the picture when collapsed or disconnected", () => {
    expect(renderPreview(EMPTY_PREVIEW_STATE)).toBe("");
    expect(renderPreview(baseState, false)).toBe("");
    const html = renderPreview(baseState);
    has(html, [
      'aria-label="设备操作预览：更新文档"', 'aria-label="停止任务：更新文档"', 'aria-label="放大操作预览：更新文档"',
      'aria-label="收起操作预览：更新文档"', 'TextEdit · Mac', 'alt="应用窗口截图"', 'src="blob:preview"',
    ], ["kulo-task-card", "kulo-computer-preview-sessions", "操作截图"]);
    expect(html).not.toMatch(/role="dialog"|aria-modal|autofocus|aria-live/);

    const collapsed = renderPreview({ ...baseState, collapsed: true });
    has(collapsed, ['aria-label="展开操作预览：更新文档"', 'aria-expanded="false"', 'aria-label="停止任务：更新文档"'],
      ['blob:preview', "<img"]);
    expect(collapsed).toMatch(/<div[^>]*hidden=""/);
    has(renderPreview({ ...baseState, collapsed: true, stops: { "ticket-1": { pending: false, error: "停止请求未确认" } } }),
      ['role="alert"', "停止请求未确认", "重试停止"]);
  });

  it("keeps recovery and permission controls specific to the selected tool", () => {
    has(renderPreview({ ...baseState, displays: { "desktop-1": { state: "unavailable", permissionRequired: "screen", message: "需要录屏权限才能预览窗口" } } }),
      ['aria-label="检查Mac的系统权限"', "检查权限", "需要录屏权限才能预览窗口", "重新连接"]);
    const chatBrowser = { ...browserSession, ticketId: "chat:root:browser:remote" };
    has(renderPreview({ ...baseState, sessions: [chatBrowser], displays: { "browser-2": { state: "unavailable" } } }),
      ["浏览器 · Macmini", "放大操作预览", "重新连接"], ["检查权限", "停止任务", "TextEdit", "blob:preview"]);
  });

  it("distinguishes collapsing from stopping and opens the operation waiting for handoff", () => {
    const controls = { ...client, setCollapsed: vi.fn(), openModal: vi.fn(), stopTask: vi.fn() };
    const waiting = { ...browserSession, handoff: {
      requestId: "request", target: "browser" as const, reason: "等待登录", interactive: true, expiresAt: Date.now() + 60_000,
    } };
    const state = { ...baseState, sessions: [desktopSession, waiting] };
    has(renderPreview(state), ["浏览器 · Macmini", "2 个画面", "等待登录", "接管操作"], ["blob:preview"]);
    const render = (value: ComputerPreviewState) => scoped.current!.renderTree(
      <ConversationComputerPreview state={value} client={controls} connected onStop={noopAsync} />,
      (fn) => fn === ConversationComputerPreview || fn.name === "TipBtn" || fn.name === "SmBtn",
    );
    rh.pressButton(render(state), "收起操作预览：搜索 B 站视频", Button);
    expect(controls.setCollapsed).toHaveBeenCalledWith(true);
    expect(controls.stopTask).not.toHaveBeenCalled();
    const hidden = render({ ...state, collapsed: true });
    rh.pressButton(hidden, "接管操作：搜索 B 站视频", Button);
    expect(controls.openModal).toHaveBeenCalledWith("browser-2");
    rh.pressButton(hidden, "停止任务：搜索 B 站视频", Button);
    expect(controls.stopTask).toHaveBeenCalledWith(noopAsync, "ticket-2");
    rh.pressButton(render(baseState), "放大操作预览：更新文档", Button);
    expect(controls.openModal).toHaveBeenLastCalledWith("desktop-1");
  });

  it("keeps the modal closed until requested and distinguishes repeated app labels", () => {

    has(ssr(<ComputerPreviewModal state={baseState} client={client} connected onStop={noopAsync} />), [], ["关闭放大预览"]);
    const labels = formatModalSessionLabels([
      { ...browserSession, id: "browser-mbp", deviceName: "MacBook Pro" },
      { ...desktopSession, id: "calc-mbp", deviceName: "MacBook Pro", app: "Calculator" },
      { ...desktopSession, id: "calc-mini", ticketId: "ticket-2", deviceName: "MacMini", app: "Calculator" },
    ], (zh) => zh);
    eq([labels.get("browser-mbp"), labels.get("calc-mbp"), labels.get("calc-mini")],
      ["浏览器", "Calculator · MacBook Pro", "Calculator · MacMini"]);
  });
});

describe("ComputerPreviewModal inline footer composer and handoff isolation", () => {
  const topics = [
    makeTopic({ id: "topic-a", title: "主题 A", conversationId: 101 }),
    makeTopic({ id: "topic-b", title: "主题 B", conversationId: 202 }),
  ];

  it("freezes chat:<convId> target snapshot and routes to onSendToTopic after switch", async () => {
    const chatSession = { id: "chat-sess-1", ticketId: "chat:101", tool: "browser" as const, envId: "local", deviceName: "Mac", title: "主对话浏览器" };
    const previewState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", expanded: true, selectedId: chatSession.id, activeTicketId: chatSession.ticketId,
      selectedByTicket: { [chatSession.ticketId]: chatSession.id }, sessions: [chatSession],
      displays: { [chatSession.id]: { state: "live", imageUrl: "blob:chat", capturedAt: 1 } },
    };
    const target = buildComputerPreviewTarget(chatSession, { topics, fallbackTopicId: "topic-b", fallbackConversationId: 202 });
    eq(target, { targetKind: "chat_preview", topicId: "topic-a", conversationId: 101, ticketId: "chat:101", previewSessionId: "chat-sess-1" } satisfies ModalFooterComposerTarget);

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

  it("flushes inputs, blocks remote typing, supports Handoff, restores focus on Esc", async () => {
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
    const handoffSession = {
      ...browserSession, id: "handoff-browser", ticketId: "ticket-2",
      handoff: { requestId: "req-1", reason: "请完成短信验证登录", target: "browser" as const, expiresAt: Date.now() + 60_000, interactive: true },
    };
    const handoffState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", expanded: true, selectedId: handoffSession.id, activeTicketId: handoffSession.ticketId,
      selectedByTicket: { [handoffSession.ticketId]: handoffSession.id }, sessions: [handoffSession],
      displays: { [handoffSession.id]: { state: "live", imageUrl: "blob:handoff", capturedAt: 1, deviceWidth: 1000, deviceHeight: 500 } },
    };
    const onSteerTicket = vi.fn(noopAsync), onResolveHandoff = vi.fn(async () => ({ ok: true, status: "done" })), mockStageFocus = vi.fn();
    const mockStageEl = { focus: mockStageFocus } as unknown as HTMLDivElement;
    const mockImgEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }), naturalWidth: 1000, naturalHeight: 500,
    } as unknown as HTMLImageElement;

    const renderHandoff = () => {
      const tree = renderStateful(
        <ComputerPreviewModal state={handoffState} client={interactiveClient} connected onStop={noopAsync}
          activeTopicId="topic-a" activeConversationId={101} topics={topics}
          tickets={[mkTicket("ticket-2", "搜索 B 站视频", "topic-a")]} onSteerTicket={onSteerTicket} onResolveHandoff={onResolveHandoff} />,
      );
      const stage = rh.findElementsWhere(tree, (el) => el.type === "div" && String(el.props.className).includes("kulo-computer-preview-modal-stage"))[0]!;
      const img = rh.findElementsWhere(tree, (el) => el.type === "img" && String(el.props.className).includes("kulo-computer-preview-image"))[0]!;
      if (stage.props.ref) (stage.props.ref as { current: HTMLDivElement | null }).current = mockStageEl;
      if (img.props.ref) (img.props.ref as { current: HTMLImageElement | null }).current = mockImgEl;
      return { tree, stage };
    };

    let { tree, stage } = renderHandoff();
    const keyEv = (key: string, code: string, keyCode: number, metaKey = false) => fakeKeyEvent({ key, code, keyCode, metaKey });
    (stage.props.onKeyDown as (e: unknown) => void)(keyEv("/", "Slash", 191, true));
    (stage.props.onKeyUp as (e: unknown) => void)(keyEv("/", "Slash", 191, true));
    ({ tree, stage } = renderHandoff());
    len(rh.findElements(tree, TextArea), 0);

    sentInputs.length = 0;
    (stage.props.onPointerDown as (e: unknown) => void)({ clientX: 250, clientY: 125, button: 0, detail: 1, pointerType: "mouse", pointerId: 1 });
    (stage.props.onKeyDown as (e: unknown) => void)(keyEv("a", "KeyA", 65));
    eq(sentInputs.map((ev) => ("eventType" in ev ? ev.eventType : ev.type)), ["mousePressed", "keyDown"]);

    sentInputs.length = 0;
    pressBtn(tree, "发指令…");
    eq(sentInputs, [
      expect.objectContaining({ type: "input_mouse", eventType: "mouseReleased", x: 250, y: 125, button: "left" }),
      expect.objectContaining({ type: "input_keyboard", eventType: "keyUp", key: "a", code: "KeyA" }),
    ]);

    ({ tree, stage } = renderHandoff());
    is(rh.findElements<ComponentProps<typeof Modal.Backdrop>>(tree, Modal.Backdrop)[0]!.props.isKeyboardDismissDisabled, true);
    is(stage.props.onKeyDown, undefined);
    is(stage.props["data-keyboard-suspended"], true);

    sentInputs.length = 0;
    rh.findElements<ComponentProps<typeof TextField>>(tree, TextField)[0]!.props.onChange?.("已登录完成");
    rh.findElements<ComponentProps<typeof TextArea>>(tree, TextArea)[0]!.props.onKeyDown?.({
      ...keyEv("a", "KeyA", 65), currentTarget: { value: "已登录完成", selectionStart: 5, selectionEnd: 5 },
    } as never);
    len(sentInputs, 0);

    const esc = docCap.dispatch("Escape");
    ({ tree, stage } = renderHandoff());
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(closeModal).not.toHaveBeenCalled();
    expect(mockStageFocus).toHaveBeenCalledWith({ preventScroll: true });
    is(rh.findElements<ComponentProps<typeof Modal.Backdrop>>(tree, Modal.Backdrop)[0]!.props.isKeyboardDismissDisabled, false);
    is(typeof stage.props.onKeyDown, "function");

    pressBtn(tree, "发指令…");
    ({ tree } = renderHandoff());
    rh.findElements<ComponentProps<typeof TextField>>(tree, TextField)[0]!.props.onChange?.("只补充一句，保持接管");
    ({ tree } = renderHandoff());
    await pressBtn(tree, "发消息");
    expect(onSteerTicket).toHaveBeenCalledWith(expect.objectContaining({
      targetKind: "ticket_preview", ticketId: "ticket-2", previewSessionId: "handoff-browser",
    }), "只补充一句，保持接管");
    expect(onResolveHandoff).not.toHaveBeenCalled();

    ({ tree } = renderHandoff());
    pressBtn(tree, "发指令…");
    ({ tree } = renderHandoff());
    rh.findElements<ComponentProps<typeof TextField>>(tree, TextField)[0]!.props.onChange?.("已通过验证，继续执行");
    ({ tree } = renderHandoff());
    await pressBtn(tree, "完成接管");
    expect(onResolveHandoff).toHaveBeenCalledWith("ticket-2", "done", "已通过验证，继续执行");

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
