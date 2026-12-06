import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, Modal, TextArea, TextField } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerPreviewInputEvent } from "@kulo/protocol";
import { createReactHookHarness, findElementsWhere, visibleText, type ReactHookHarness} from "../../../test/helpers/react-harness";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { KuloTaskRail } from "../tasks/task-rail";
import { ModalFooterComposer, type ModalFooterComposerTarget } from "../chat/modal-footer-composer";
import { ComputerPreviewModal, RemoteInputTracker, TaskCardComputerPreview,
  buildComputerPreviewTarget, formatModalSessionLabels, type ComputerPreviewActions, } from "./computer-preview";
import { EMPTY_PREVIEW_STATE, type ComputerPreviewState } from "./preview-client";

const multi = vi.hoisted(() => ({ active: false, key: "", instances: new Map<string, ReactHookHarness>(),
  mocks: new Map<string, typeof import("react")>(), }));

function getInst(key = multi.key): ReactHookHarness {
  let inst = multi.instances.get(key);
  if (!inst) {
    inst = createReactHookHarness();
    multi.instances.set(key, inst);
  }
  return inst;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { createReactHookHarness: mkHarness, mockReactModule } = await import("../../../test/helpers/react-harness");
  const getMock = () => {
    let mod = multi.mocks.get(multi.key);
    if (!mod) {
      let inst = multi.instances.get(multi.key);
      if (!inst) {
        inst = mkHarness();
        multi.instances.set(multi.key, inst);
      }
      mod = mockReactModule(actual, inst);
      multi.mocks.set(multi.key, mod);
    }
    return mod;
  };
  const wrap = <K extends keyof typeof actual>(k: K) => (...args: unknown[]) =>
      (multi.active ? (getMock()[k] as (...a: unknown[]) => unknown)(...args) : (actual[k] as (...a: unknown[]) => unknown)(...args));
  return { ...actual, useState: wrap("useState"), useReducer: wrap("useReducer"), useRef: wrap("useRef"),
    useEffect: wrap("useEffect"), useLayoutEffect: wrap("useLayoutEffect"),
    useCallback: wrap("useCallback"), useMemo: wrap("useMemo"),
    useContext: wrap("useContext"), useSyncExternalStore: wrap("useSyncExternalStore"), useId: wrap("useId"),
  };
});

function expandTree(node: ReactNode, path = "root", mounted = new Set<string>()): ReactNode {
  if (Array.isArray(node)) return node.map((child, i) => expandTree(child, `${path}[${i}]`, mounted));
  if (!isValidElement<{ children?: ReactNode }>(node)) return node;
  if (typeof node.type === "function" && (node.type === ComputerPreviewModal || node.type === ModalFooterComposer || node.type.name === "PreviewViewport")) {
    const key = `${path}:${node.key ?? (node.type.name || "fn")}`;
    mounted.add(key);
    const prevKey = multi.key;
    multi.key = key;
    getInst(key).beginRender();
    const out = (node.type as (p: Record<string, unknown>) => ReactNode)(node.props as Record<string, unknown>);
    multi.key = prevKey;
    return expandTree(out, key, mounted);
  }
  if (node.props.children !== undefined) {
    return { ...node, props: { ...node.props,
        children: expandTree(node.props.children, `${path}/${typeof node.type === "string" ? node.type : "el"}`, mounted) } };
  }
  return node;
}

function renderStateful(el: ReactElement): ReactNode {
  const mounted = new Set<string>();
  multi.active = true;
  let tree: ReactNode;
  try {
    tree = expandTree(el, "root", mounted); }
  finally { multi.active = false; }
  for (const [k, inst] of multi.instances) {
    if (!mounted.has(k)) {
      inst.unmount();
      multi.instances.delete(k);
      multi.mocks.delete(k);
    }
  }
  for (const [k, inst] of multi.instances) {
    multi.key = k;
    inst.flushEffects();
  }
  return tree;
}

function resetMulti() {
  for (const [k, inst] of multi.instances) {
    multi.key = k;
    inst.reset();
  }
  multi.instances.clear();
  multi.mocks.clear();
  multi.active = false;
  multi.key = "";
}

const desktopSession = { id: "desktop-1", ticketId: "ticket-1", tool: "desktop" as const, envId: "local",
  deviceName: "Mac", title: "更新文档", app: "TextEdit" };
const browserSession = { id: "browser-2", ticketId: "ticket-2", tool: "browser" as const, envId: "remote",
  deviceName: "Macmini", title: "搜索 B 站视频" };
const baseState: ComputerPreviewState = {
  ...EMPTY_PREVIEW_STATE, connection: "connected", selectedId: "desktop-1", activeTicketId: "ticket-1",
  selectedByTicket: { "ticket-1": "desktop-1" }, sessions: [desktopSession],
  displays: { "desktop-1": { state: "live", imageUrl: "blob:preview", capturedAt: 1 } }, };
const client: ComputerPreviewActions = {
  setCollapsed: vi.fn(), setExpanded: vi.fn(), expandTicket: vi.fn(), collapseTicket: vi.fn(),
  openModal: vi.fn(), closeModal: vi.fn(), select: vi.fn(), stopTask: vi.fn(), retry: vi.fn(), frameFailed: vi.fn(),
};
const renderCard = (value: ComputerPreviewState, sessions = value.sessions) =>
  renderToStaticMarkup(<TaskCardComputerPreview ticketId="ticket-1" ticketTitle="更新文档" showInlineControls sessions={sessions} state={value} client={client} connected onStop={async () =>
    {}} />);
const mkTicket = (id: string, title: string, originTopicId?: string) =>
  makeTicket({ id, title, role: "developer", roleLabel: "开发智能体", workspaceDir: "/project",
    ...(originTopicId ? { originTopicId } : {}), startedRunningAt: Date.now(), accumulatedRunningMs: 0 });
const pressBtn = (tree: ReactNode, label: string) => findElementsWhere<ComponentProps<typeof Button>>(tree,
    (el) => el.type === Button && visibleText(el.props.children as ReactNode).includes(label))[0]!.props.onPress?.({} as never);

beforeEach(() => resetMulti());
afterEach(() => {
  resetMulti();
  vi.unstubAllGlobals();
});

describe("embedded task card operation preview", () => {
  it("renders compact embedded preview with zoom overlay and no inline switcher", () => {
    const html = renderCard(baseState,
      [desktopSession, { ...desktopSession, id: "browser-1b", tool: "browser" as const, app: undefined }]);
    for (const s of ['aria-label="设备操作预览：更新文档"', 'aria-label="停止任务：更新文档"', 'aria-label="放大操作预览：更新文档"',
      'aria-label="收起操作预览：更新文档"', "kulo-task-preview-viewport-frame", "kulo-task-preview-zoom-button", 'alt="应用窗口截图"']) {
      expect(html).toContain(s);
    }
    for (const s of ["kulo-task-preview-bar", "kulo-computer-preview-sessions", "操作截图"]) expect(html).not.toContain(s);
    expect(html).not.toMatch(/role="dialog"|aria-modal|autofocus|aria-live/);
  });

  it("keeps stop and error recovery accessible while collapsed", () => {
    const collapsed = renderCard({ ...baseState, collapsed: true });
    expect(collapsed).toContain('aria-label="展开操作预览：更新文档"');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain('aria-label="停止任务：更新文档"');
    expect(collapsed).not.toContain('aria-label="放大操作预览：更新文档"');
    expect(collapsed).toMatch(/<div[^>]*hidden=""/);

    const failed = renderCard({ ...baseState, collapsed: true, stops: { "ticket-1": { pending: false, error: "停止请求未确认" } } });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("停止请求未确认");
    expect(failed).toContain("重试停止");
  });

  it("offers desktop-only permission recovery", () => {
    const desktop = renderCard({ ...baseState,
      displays: { "desktop-1": { state: "unavailable", permissionRequired: "screen", message: "需要录屏权限才能预览窗口" } } });
    expect(desktop).toContain('aria-label="检查Mac的系统权限"');
    expect(desktop).toContain("检查权限");
    const browserSess = [{ ...desktopSession, tool: "browser" as const, app: undefined }];
    const browser = renderCard({ ...baseState, sessions: browserSess, displays: { "desktop-1": { state: "unavailable" } } }, browserSess);
    expect(browser).not.toContain("检查权限");
  });

  it("embeds previews in KuloTaskRail and falls back to orphan card when ticket is unsynced", () => {
    const multiState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", selectedId: "browser-2", activeTicketId: "ticket-2",
      selectedByTicket: { "ticket-1": "desktop-1", "ticket-2": "browser-2" }, sessions: [desktopSession, browserSession],
      displays: { "desktop-1": { state: "live", imageUrl: "blob:p1", capturedAt: 1 },
        "browser-2": { state: "live", imageUrl: "blob:p2", capturedAt: 2 } }, };
    const html = renderToStaticMarkup(
      <KuloTaskRail tickets={[mkTicket("ticket-2", "搜索 B 站视频"), mkTicket("ticket-1", "更新文档")]} onProject={() =>
        {}} onArchive={async () => {}} computerPreview={{ state: multiState, client, onStop: async () => {} }} />,);
    expect(html).toContain('aria-label="收起操作预览：搜索 B 站视频"');
    expect(html).toContain('aria-label="展开操作预览：更新文档"');
    expect(html).not.toContain('aria-label="归档任务：搜索 B 站视频"');
    expect(html).toContain('class="kulo-task-device-name" title="Macmini">Macmini<');
    expect(html.indexOf("kulo-task-card-head")).toBeLessThan(html.indexOf("kulo-task-preview-viewport-frame"));
    expect(html.indexOf("kulo-task-preview-viewport-frame")).toBeLessThan(html.indexOf("kulo-task-card-preview-foot"));
    for (const btn of html.match(/<button\b[\s\S]*?<\/button>/g) ?? []) expect(btn.match(/<button\b/g)).toHaveLength(1);

    const orphan = renderToStaticMarkup(<KuloTaskRail tickets={[]} onProject={() =>
      {}} computerPreview={{ state: baseState, client, onStop: async () => {} }} />);
    expect(orphan).toContain("kulo-task-preview-orphans");
    expect(orphan).toContain('aria-label="停止任务：更新文档"');
    expect(orphan).not.toContain("暂无后台任务");
  });

  it("renders closed modal cleanly and disambiguates duplicate session labels", () => {
    expect(renderToStaticMarkup(<ComputerPreviewModal state={baseState} client={client} connected onStop={async () =>
      {}} />)).not.toContain("关闭放大预览");
    const labels = formatModalSessionLabels([{ ...browserSession, id: "browser-mbp", deviceName: "MacBook Pro" },
      { ...desktopSession, id: "calc-mbp", deviceName: "MacBook Pro", app: "Calculator" },
      { ...desktopSession, id: "calc-mini", ticketId: "ticket-2", deviceName: "MacMini", app: "Calculator" },], (zh) => zh);
    expect(labels.get("browser-mbp")).toBe("浏览器");
    expect(labels.get("calc-mbp")).toBe("Calculator · MacBook Pro");
    expect(labels.get("calc-mini")).toBe("Calculator · MacMini");
  });
});

describe("ComputerPreviewModal inline footer composer and handoff isolation", () => {
  const topics = [makeTopic({ id: "topic-a", title: "主题 A", conversationId: 101 }),
    makeTopic({ id: "topic-b", title: "主题 B", conversationId: 202 })];

  it("freezes chat:<convId> target snapshot and routes strictly to onSendToTopic after topic switch", async () => {
    const chatSession = { id: "chat-sess-1", ticketId: "chat:101", tool: "browser" as const, envId: "local",
      deviceName: "Mac", title: "主对话浏览器" };
    const previewState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", expanded: true, selectedId: chatSession.id, activeTicketId: chatSession.ticketId,
      selectedByTicket: { [chatSession.ticketId]: chatSession.id }, sessions: [chatSession],
      displays: { [chatSession.id]: { state: "live", imageUrl: "blob:chat", capturedAt: 1 } }, };
    const target = buildComputerPreviewTarget(chatSession, { topics, fallbackTopicId: "topic-b", fallbackConversationId: 202 });
    expect(target).toEqual({ targetKind: "chat_preview", topicId: "topic-a", conversationId: 101,
      ticketId: "chat:101", previewSessionId: "chat-sess-1" } satisfies ModalFooterComposerTarget);

    const onSendToTopic = vi.fn(async () => {});
    const onSteerTicket = vi.fn(async () => {});
    const render = (activeTopicId: string, activeConversationId: number) => renderStateful(
      <ComputerPreviewModal state={previewState} client={client} connected onStop={async () =>
        {}} activeTopicId={activeTopicId} activeConversationId={activeConversationId} topics={topics} tickets={[]} onSendToTopic={onSendToTopic} onSteerTicket={onSteerTicket} />,
    );
    let tree = render("topic-a", 101);
    tree = render("topic-b", 202);
    pressBtn(tree, "发指令…");
    tree = render("topic-b", 202);
    findElementsWhere<ComponentProps<typeof TextField>>(tree, (el) => el.type === TextField)[0]!.props.onChange?.("帮我切换到订单页");
    tree = render("topic-b", 202);
    await pressBtn(tree, "发送");
    expect(onSendToTopic).toHaveBeenCalledWith(target, "帮我切换到订单页");
    expect(onSteerTicket).not.toHaveBeenCalled();
  });

  it("flushes held inputs before expanding, blocks remote typing while expanded, supports dual Handoff buttons, and restores focus on capture Esc",
    async () => {
    const captureListeners = new Set<(event: KeyboardEvent) => void>();
    vi.stubGlobal("document", { addEventListener: (_t: string, fn: (e: KeyboardEvent) => void, capture?: boolean) =>
        { if (capture) captureListeners.add(fn); },
      removeEventListener: (_t: string, fn: (e: KeyboardEvent) => void, capture?: boolean) =>
        { if (capture) captureListeners.delete(fn); },
    });
    const sentInputs: ComputerPreviewInputEvent[] = [];
    const closeModal = vi.fn();
    const interactiveClient: ComputerPreviewActions = { ...client, closeModal, sendInput: vi.fn((_id, ev) => {
      sentInputs.push(ev);
      return true; }) };
    const handoffSession = { ...browserSession, id: "handoff-browser", ticketId: "ticket-2",
      handoff: { requestId: "req-1", reason: "请完成短信验证登录", target: "browser" as const, expiresAt: Date.now() + 60_000, interactive: true },
    };
    const handoffState: ComputerPreviewState = {
      ...EMPTY_PREVIEW_STATE, connection: "connected", expanded: true, selectedId: handoffSession.id, activeTicketId: handoffSession.ticketId,
      selectedByTicket: { [handoffSession.ticketId]: handoffSession.id }, sessions: [handoffSession],
      displays: { [handoffSession.id]: { state: "live", imageUrl: "blob:handoff", capturedAt: 1, deviceWidth: 1000, deviceHeight: 500 } },
    };
    const onSteerTicket = vi.fn(async () => {});
    const onResolveHandoff = vi.fn(async () => ({ ok: true, status: "done" }));
    const mockStageFocus = vi.fn();
    const mockStageEl = { focus: mockStageFocus } as unknown as HTMLDivElement;
    const mockImgEl = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }),
      naturalWidth: 1000, naturalHeight: 500 } as unknown as HTMLImageElement;

    const renderHandoff = () => {
      const tree = renderStateful(
        <ComputerPreviewModal state={handoffState} client={interactiveClient} connected onStop={async () =>
          {}} activeTopicId="topic-a" activeConversationId={101} topics={topics} tickets={[mkTicket("ticket-2", "搜索 B 站视频", "topic-a")]} onSteerTicket={onSteerTicket} onResolveHandoff={onResolveHandoff} />,
      );
      const stage = findElementsWhere(tree,
        (el) => el.type === "div" && typeof el.props.className === "string" && el.props.className.includes("kulo-computer-preview-modal-stage"))[0]!;
      const img = findElementsWhere(tree,
        (el) => el.type === "img" && typeof el.props.className === "string" && el.props.className.includes("kulo-computer-preview-image"))[0]!;
      const sRef = stage.props.ref as { current: HTMLDivElement | null } | undefined;
      if (sRef) sRef.current = mockStageEl;
      const iRef = img.props.ref as { current: HTMLImageElement | null } | undefined;
      if (iRef) iRef.current = mockImgEl;
      return { tree, stage };
    };

    let { tree, stage } = renderHandoff();
    const keyEv = (key: string, code: string, keyCode: number, metaKey = false) =>
      ({ key, code, keyCode, metaKey, ctrlKey: false, altKey: false, shiftKey: false, nativeEvent: { isComposing: false },
        preventDefault: vi.fn(), stopPropagation: vi.fn() });
    (stage.props.onKeyDown as (e: unknown) => void)(keyEv("/", "Slash", 191, true));
    (stage.props.onKeyUp as (e: unknown) => void)(keyEv("/", "Slash", 191, true));
    ({ tree, stage } = renderHandoff());
    expect(findElementsWhere(tree, (el) => el.type === TextArea)).toHaveLength(0);

    sentInputs.length = 0;
    (stage.props.onPointerDown as (e: unknown) =>
      void)({ clientX: 250, clientY: 125, button: 0, detail: 1, pointerType: "mouse", pointerId: 1 });
    (stage.props.onKeyDown as (e: unknown) => void)(keyEv("a", "KeyA", 65));
    expect(sentInputs.map((ev) => ("eventType" in ev ? ev.eventType : ev.type))).toEqual(["mousePressed", "keyDown"]);

    sentInputs.length = 0;
    pressBtn(tree, "发指令…");
    expect(sentInputs).toEqual([
      expect.objectContaining({ type: "input_mouse", eventType: "mouseReleased", x: 250, y: 125, button: "left" }),
      expect.objectContaining({ type: "input_keyboard", eventType: "keyUp", key: "a", code: "KeyA" }),]);

    ({ tree, stage } = renderHandoff());
    expect(findElementsWhere<ComponentProps<typeof Modal.Backdrop>>(tree, (el) => el.type === Modal.Backdrop)[0]!.props.isKeyboardDismissDisabled).toBe(true);
    expect(stage.props.onKeyDown).toBeUndefined();
    expect(stage.props["data-keyboard-suspended"]).toBe(true);

    sentInputs.length = 0;
    findElementsWhere<ComponentProps<typeof TextField>>(tree, (el) => el.type === TextField)[0]!.props.onChange?.("已登录完成");
    findElementsWhere<ComponentProps<typeof TextArea>>(tree, (el) => el.type === TextArea)[0]!.props.onKeyDown?.({ ...keyEv("a", "KeyA", 65),
        currentTarget: { value: "已登录完成", selectionStart: 5, selectionEnd: 5 } } as never);
    expect(sentInputs).toHaveLength(0);

    const esc = { key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
      defaultPrevented: false, isComposing: false, keyCode: 27, preventDefault: vi.fn(function (this: { defaultPrevented: boolean }) {
      this.defaultPrevented = true; }), stopPropagation: vi.fn() };
    for (const fn of [...captureListeners]) fn(esc as unknown as KeyboardEvent);
    ({ tree, stage } = renderHandoff());
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(closeModal).not.toHaveBeenCalled();
    expect(mockStageFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(findElementsWhere<ComponentProps<typeof Modal.Backdrop>>(tree, (el) => el.type === Modal.Backdrop)[0]!.props.isKeyboardDismissDisabled).toBe(false);
    expect(typeof stage.props.onKeyDown).toBe("function");

    pressBtn(tree, "发指令…");
    ({ tree } = renderHandoff());
    findElementsWhere<ComponentProps<typeof TextField>>(tree, (el) => el.type === TextField)[0]!.props.onChange?.("只补充一句，保持接管");
    ({ tree } = renderHandoff());
    await pressBtn(tree, "发消息");
    expect(onSteerTicket).toHaveBeenCalledWith(expect.objectContaining({ targetKind: "ticket_preview",
      ticketId: "ticket-2", previewSessionId: "handoff-browser" }), "只补充一句，保持接管");
    expect(onResolveHandoff).not.toHaveBeenCalled();

    ({ tree } = renderHandoff());
    pressBtn(tree, "发指令…");
    ({ tree } = renderHandoff());
    findElementsWhere<ComponentProps<typeof TextField>>(tree, (el) => el.type === TextField)[0]!.props.onChange?.("已通过验证，继续执行");
    ({ tree } = renderHandoff());
    await pressBtn(tree, "完成接管");
    expect(onResolveHandoff).toHaveBeenCalledWith("ticket-2", "done", "已通过验证，继续执行");
  });

  it("flushes active touches, dragged mouse buttons, and held keys via RemoteInputTracker", () => {
    const tracker = new RemoteInputTracker();
    tracker.recordTouchStart(7, 10, 20);
    tracker.recordTouchMove(7, 50, 60);
    tracker.recordMouseDown("left", 100, 100);
    tracker.recordMouseMove(140, 180);
    tracker.recordKeyDown("Shift", "ShiftLeft", 16);
    expect(tracker.hasHeldInputs()).toBe(true);
    const flushed: ComputerPreviewInputEvent[] = [];
    expect(tracker.flush((ev) => {
      flushed.push(ev);
      return true; })).toBe(3);
    expect(tracker.hasHeldInputs()).toBe(false);
    expect(flushed).toEqual([{ type: "input_touch", eventType: "touchEnd", touchPoints: [{ x: 50, y: 60, id: 7 }] },
      { type: "input_mouse", eventType: "mouseReleased", x: 140, y: 180, button: "left", clickCount: 1, modifiers: 0 },
      { type: "input_keyboard", eventType: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, modifiers: 0 },
    ]);
  });
});
