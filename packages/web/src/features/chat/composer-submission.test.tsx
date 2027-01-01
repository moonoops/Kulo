import { act, useRef, useState } from "react";
import { formatSideQuestionInsertDraft, type ChatAttachment, type ChatDisplayItem, type ClientToHubMessage, type LiveStreamState, type ProjectView, type TopicSummary } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeSettings, makeTopic, noop } from "../../../test/helpers/fixtures";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { KuloComposer, type DraftAttachment } from "../../kulo-composer";
import { setLanguage } from "../../kulo-i18n";
import { CollaborationContext } from "../collaboration/context";
import { useConversationState } from "../shell/use-conversation-state";
import type { HubConnection } from "../shell/use-workbench-state";
import { ConversationMessageList } from "./conversation-message-row";
import { KuloTurnErrorCard } from "./conversation-scene";
import type { PendingSubmissionBackup, ReliableOutboxRecord } from "./reliable-outbox";
import { useChatSubmission } from "./use-chat-submission";

const dom = createDomHarness();

function makeImageAttachment(id = "img-1", name = "shot.png"): ChatAttachment {
  return { id, name, mimeType: "image/png", size: 128, kind: "image", url: `/api/uploads/${id}` };
}

function failedGroupSend(sequence: number, text = "朋友们好啊"): ReliableOutboxRecord {
  const id = `group-${sequence}`;
  return {
    id, sequence, scope: "scope-1", createdAt: Date.now(), state: "failed", attempt: 1, nextAttemptAt: 0,
    errorCode: "workspace_mention_required", error: "请用 @ 点名希望回复的成员。",
    envelope: { type: "chat.send", requestId: id, topicId: "team", content: text, expectedWorkspaceRevision: 7,
      replyTo: { messageId: 12, role: "user", text: "群里的消息" }, attachments: [makeImageAttachment()] },
  };
}

function makeFakeImageFile(name = "shot.png"): File {
  const f = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }) as File;
  Object.defineProperty(f, "name", { value: name });
  return f;
}

describe("KuloComposer + useConversationState + useChatSubmission wiring", () => {
  beforeAll(async () => {
    await dom.setup();
    vi.stubGlobal("Image", class extends EventTarget {});
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:test-preview"), revokeObjectURL: vi.fn() }));
  });

  afterEach(async () => {
    setLanguage("zh-CN");
    vi.restoreAllMocks();
    await dom.cleanup();
  });

  afterAll(() => dom.teardown());

  async function mountWorkbench(opts: {
    initialOutbox?: ReliableOutboxRecord[];
    topicsLoaded?: boolean;
    renderMessages?: boolean;
    targetedRetry?: boolean;
    loadingSettings?: boolean;
    member?: string;
    live?: LiveStreamState;
    project?: ProjectView;
    targetDeviceId?: string;
    captureSeenSpeech?: () => number[];
    onSideQuestionSubmit?: (q: string) => Promise<boolean> | boolean;
    canLoadHistory?: boolean;
    historyCursor?: number;
    onLoadEarlier?: (loadOpts?: { beforeCommit?: () => void }) => Promise<void> | void;
  } = {}) {
    const enqueued: Array<{ envelope: ClientToHubMessage; metadata?: unknown }> = [];
    const discarded: string[] = [];
    const rootTopic: TopicSummary = makeTopic({ id: "root", master: true, title: "主会话", conversationId: 1 });
    const team = (id: string, revision: number) => makeTopic({ id: "team", conversationId: 3,
      collaboration: { kind: "topic", members: ["kulo", id], revision } });
    const activeTopic = opts.member ? team(opts.member, 1) : opts.project ? makeTopic({ id: "a", conversationId: 2, projectId: opts.project.id, targetDeviceId: opts.targetDeviceId }) : rootTopic;
    let shellRenders = 0;
    let actionError: string | null = null;
    let convApi!: ReturnType<typeof useConversationState>;
    let setConversationLoaded!: (loaded: boolean) => void;
    let setConnection!: (state: { connected: boolean; subscriptionsReady: boolean }) => void;
    let setLive!: (next: LiveStreamState) => void;
    let setMessages!: (rows: ChatDisplayItem[]) => void;
    const assistantItems: never[] = [];
    let subApi!: ReturnType<typeof useChatSubmission>;
    let setMembership!: (id: string) => void;
    let setOutboxExternal!: React.Dispatch<React.SetStateAction<ReliableOutboxRecord[]>>;
    let setProjectExternal!: (next: ProjectView) => void;

    const clearError = vi.fn();
    const retryQueuedWs = vi.fn();
    const sendWsWithAck = vi.fn(async (_input: ClientToHubMessage) => ({}));
    const waitForQueuedAck = vi.fn(async () => ({}));
    const loadEarlierMessages = vi.fn(async (loadOpts?: { beforeCommit?: () => void }) => {
      await opts.onLoadEarlier?.(loadOpts);
    });
    const enqueueWs = vi.fn(async (envelope: ClientToHubMessage, metadata?: unknown) => {
      enqueued.push({ envelope, metadata });
      return {
        id: `out-${enqueued.length}`,
        sequence: enqueued.length,
        scope: "scope-1",
        envelope,
        metadata,
        state: "queued",
        createdAt: Date.now(),
        attempt: 0,
        nextAttemptAt: 0,
      } as ReliableOutboxRecord;
    });
    const discardFailedWs = vi.fn(async (id: string, scope?: string, sequence?: number) => {
      discarded.push(id);
      setOutboxExternal(rows => rows.filter(r => r.id !== id || r.scope !== scope || (sequence !== undefined && r.sequence !== sequence)));
    });

    function Harness() {
      shellRenders++;
      const [topics, setTopics] = useState<TopicSummary[]>(opts.project || opts.member ? [rootTopic, activeTopic] : [rootTopic]);
      const [activeTopicId, selectTopic] = useState(activeTopic.id);
      const [conversationLoaded, setLoaded] = useState(true);
      const [connection, updateConnection] = useState({ connected: true, subscriptionsReady: true });
      const [live, updateLive] = useState<LiveStreamState>(opts.live ?? { busy: false, activeTools: [], queuedCount: 0 });
      setConnection = updateConnection;
      setLive = updateLive;
      const [messages, setRows] = useState<ChatDisplayItem[]>([]);
      setMessages = setRows;
      setConversationLoaded = setLoaded;
      setMembership = id => setTopics([rootTopic, team(id, 2)]);
      const [activeProject, setProject] = useState(opts.project);
      setProjectExternal = setProject;
      const [outboxRecords, setOutboxRecords] = useState<ReliableOutboxRecord[]>(opts.initialOutbox ?? []);
      const [, setErr] = useState<string | null>(null);
      setOutboxExternal = setOutboxRecords;

      const composerRef = useRef<HTMLTextAreaElement>(null);
      const chatScrollRef = useRef<HTMLDivElement>(null);
      const returnChatScrollRef = useRef(null);
      const projectedTicketRef = useRef<string | undefined>(undefined);

      const hub = {
        ...connection,
        targetedRetry: opts.targetedRetry === true,
        settings: opts.loadingSettings ? null : makeSettings(),
        outboxReady: true,
        deliveryScope: "scope-1",
        activeTopicId,
        topics,
        setTopics,
        projects: activeProject ? [activeProject] : [],
        messages, assistantItems, tickets: [],
        newMessageIds: new Set<number>(),
        conversationLoaded,
        canLoadHistory: opts.canLoadHistory ?? false,
        historyCursor: opts.historyCursor,
        historyLoading: false,
        showProcess: false,
        live,
        topicsLoaded: opts.topicsLoaded ?? true,
        lastError: null,
        outboxRecords,
        clearError,
        selectTopic,
        enqueueWs,
        retryQueuedWs,
        waitForQueuedAck,
        removeAcceptedWs: vi.fn(async () => {}),
        discardFailedWs,
        sendWsWithAck,
        loadEarlierMessages,
        acceptPage: () => true,
      } as unknown as HubConnection;

      const conv = useConversationState(
        hub,
        {
          sizeClass: "expanded",
          settingsMode: false,
          setSettingsMode: vi.fn(),
          settingsDirty: false,
          setSettingsDirty: vi.fn(),
          setSheet: vi.fn(),
          setProjectedTicketId: vi.fn(),
          setActionError: (v) => {
            actionError = typeof v === "function" ? v(actionError) : v;
            setErr(actionError);
          },
          leaveToChat: vi.fn(),
          language: "zh-CN",
          agentName: "Kulo",
          actionError,
          composerRef,
          chatScrollRef,
          returnChatScrollRef,
        },
        { module: "appearance", bumpEpoch: vi.fn(), runGuarded: (fn) => fn() },
      );

      const member = topics.find(t => t.id === "team")?.collaboration?.members[1];
      const sub = useChatSubmission({
        ...conv.submissionSlice,
        ...(opts.captureSeenSpeech ? { captureSeenSpeech: opts.captureSeenSpeech } : {}),
        workspaceAgents: member ? [{ id: member, name: "Coder" }, { id: "kulo", name: "Kulo" }] : [],
        ...(opts.onSideQuestionSubmit ? { onSideQuestionSubmit: opts.onSideQuestionSubmit } : {}),
        projectedTicketId: undefined,
        projectedTicketRef,
        ticketById: new Map(),
        inspectedTicket: null,
        closeProjection: vi.fn(),
        clientId: "client-1",
      });

      convApi = conv;
      subApi = sub;

      const group = activeTopicId === "team";
      return <CollaborationContext.Provider value={{
        available: true, agents: [], reload: vi.fn(), editAgent: noop, editTopic: noop, openTopic: noop,
        efforts: { busy: false, select: noop, view: { topicId: activeTopicId, groupId: group ? "team" : undefined, revision: "1",
          members: [{ id: "kulo", name: "Kulo" }, ...(member && group ? [{ id: member, name: "Coder" }] : [])]
            .map(m => ({ ...m, defaultLevel: "high", options: [{ id: "low" }, { id: "high" }] })),
        } },
      }}>
        <div ref={chatScrollRef} className="mc-chat-scroll" onScroll={conv.onScroll}>
          <div key={conv.streamKey} className="kulo-conversation-stream">
            {opts.renderMessages && <ConversationMessageList {...conv.msgListProps} topic={conv.submissionSlice.activeTopic}
              onPreviewImage={noop} onNavigateReply={noop} onResumePaused={noop}
              onEditSubmission={conv.recoverSub} onRetrySubmission={sub.dispatchSubmissionWithAck} />}
            {opts.renderMessages && conv.runFailure && <KuloTurnErrorCard descriptor={conv.runFailure.desc}
              notice={conv.runFailure.notice} sourceMessageId={conv.runFailure.sourceMessageId} onNavigateReply={noop}
              onRetry={() => void conv.retryTurn()} retrying={conv.retryingTurn} onDismiss={() => conv.dismissFailure()} />}
          </div>
        </div>
        <KuloComposer
          {...conv.composerProps}
          connected
          canQueueMessages
          allowVoice={false}
          busy={hub.live.busy} onAbort={conv.abort}
          chatEfforts conversationKey={activeTopicId}
          onSubmit={() => void sub.submitMessage()}
        />
      </CollaborationContext.Provider>;
    }

    await dom.mount(<Harness />);

    const textarea = () => {
      const el = document.querySelector<HTMLTextAreaElement>("textarea[data-kulo-companion-input]");
      expect(el).toBeTruthy();
      return el!;
    };

    const typeText = async (value: string, caret = value.length) => {
      const el = textarea();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
        Object.assign(el, { selectionStart: caret, selectionEnd: caret });
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    const pressEnter = async () => {
      const el = textarea();
      await act(async () => {
        const ev = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
          key: "Enter",
          keyCode: 13,
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposing: false,
        });
        el.dispatchEvent(ev);
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    const enqueueImage = async (att = makeImageAttachment()) => {
      vi.spyOn(kuloRest, "ensureMediaSession").mockResolvedValue({
        expiresAt: Date.now() + 60_000,
        limits: { imageBytes: 25e6, audioBytes: 50e6, videoBytes: 250e6, fileBytes: 25e6, messageBytes: 300e6, maxAttachments: 16 },
      });
      vi.spyOn(kuloRest, "uploadFile").mockResolvedValue(att);
      await act(async () => {
        convApi.composerProps.onEnqueueFiles([makeFakeImageFile(att.name)]);
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    return {
      enqueued,
      retryQueuedWs,
      sendWsWithAck,
      discarded,
      discardFailedWs,
      loadEarlierMessages,
      textarea,
      typeText,
      pressEnter,
      enqueueImage,
      getShellRenders: () => shellRenders,
      getActionError: () => actionError,
      getConv: () => convApi,
      setMessages: (rows: ChatDisplayItem[]) => act(() => setMessages(rows)),
      setLoaded: (loaded: boolean) => act(() => setConversationLoaded(loaded)),
      setConnection: (connected: boolean, subscriptionsReady: boolean) => act(() => setConnection({ connected, subscriptionsReady })),
      setLive: (next: LiveStreamState) => act(() => setLive(next)),
      getSub: () => subApi,
      setProject: (next: ProjectView) => act(() => setProjectExternal(next)),
      replaceMember: (id: string) => act(() => setMembership(id)),
      setOutbox: async (next: ReliableOutboxRecord[]) => {
        await act(async () => {
          setOutboxExternal(next);
          await Promise.resolve();
        });
      },
    };
  }

  const target = { sourceMessageId: 11, failureTaskId: 9 };
  const interrupted: ChatDisplayItem[] = [
    { id: 11, role: "user", text: "请核实第一件事" },
    { id: 12, role: "system_note", text: "回复中断", meta: { ...target, retryable: true } },
    { id: 13, role: "user", text: "再核实第二件事" },
    { id: 14, role: "assistant", text: "第二件事已完成" },
  ];
  it("continues only the indicated earlier reply, retaining later answers and surfacing rejection", async () => {
    const h = await mountWorkbench({ renderMessages: true, targetedRetry: true });
    await h.setMessages(interrupted);
    const offered = () => document.body.textContent?.includes("继续回答");
    expect(offered()).toBe(true);
    await h.setConnection(false, false);
    expect(offered()).toBe(false);
    await h.setConnection(true, false);
    expect(offered()).toBe(false);
    await h.setConnection(true, true);
    await h.setLive({ busy: true, activeTools: [], queuedCount: 0 });
    expect(offered()).toBe(false);
    await h.setLive({ busy: false, activeTools: [], queuedCount: 0 });
    h.sendWsWithAck.mockRejectedValueOnce(new Error("原授权已撤销"));
    await dom.press(dom.named("继续回答"));
    expect(h.sendWsWithAck.mock.calls.map(([msg]) => msg)).toEqual([{
      type: "chat.retry", topicId: "root", expectedConversationId: 1, retryOf: target, requestId: expect.any(String),
    }]);
    expect(h.getActionError()).toContain("原授权已撤销");
    expect(h.enqueued).toEqual([]);
    expect(document.body.textContent).toContain("第二件事已完成");
    await h.setMessages(interrupted.slice(1));
    expect(offered()).toBe(false);
    for (const meta of [target, { ...target, retryable: 1 }, { ...target, retryable: true, failureTaskId: "9" },
      { ...target, retryable: true, path: "acp" }, { ...target, retryable: true, failureReason: "main_brain_partial" },
      { ...target, retryable: true, sourceMessageId: 14 }, { ...target, retryable: true, failureTaskId: 1.5 }]) {
      await h.setMessages(interrupted.map(item => item.role === "system_note" ? { ...item, meta } : item));
      expect(offered()).toBe(false);
    }
  });
  it("hides earlier recovery on a legacy Hub even if the local page still contains the note", async () => {
    const h = await mountWorkbench({ renderMessages: true });
    await h.setMessages(interrupted);
    expect(document.body.textContent).toContain("查看原消息");
    expect(document.body.textContent).not.toContain("继续回答");
  });
  it("copies only the confirmed failure facts on demand, even if no model or Hub is reachable", async () => {
    const h = await mountWorkbench({ renderMessages: true });
    await h.setConnection(false, false);
    await h.setMessages([{ id: 12, role: "system_note", text: "私人原话", meta: { ...target,
      failureStage: "model_stream", timeoutCategory: "idle_timeout", hubVersion: "0.1.14", account: "私人账号" } }]);
    expect(dom.clipboardWrites).toEqual([]);
    await dom.press(dom.named("复制排查说明"));
    expect(dom.clipboardWrites).toHaveLength(1);
    const copy = dom.clipboardWrites[0]!;
    for (const expected of ["# Kulo", "0.1.14", "模型输出", "停流超时", "根因未知", "合成复现", "反例"]) {
      expect(copy).toContain(expected);
    }
    expect(copy).not.toMatch(/私人|failureTaskId|sourceMessageId/);
    expect(h.enqueued).toEqual([]);
    expect(h.sendWsWithAck).not.toHaveBeenCalled();
  });
  it.each(["async", "sync"])("keeps only the sanitized handoff selectable if copying is denied (%s)", async mode => {
    const h = await mountWorkbench({ renderMessages: true });
    const note = { id: 12, role: "system_note" as const, text: "私人原话" };
    await h.setMessages([{ ...note, meta: { sourceMessageId: 11 } }]);
    expect(document.body.textContent).not.toContain("复制排查说明");
    await h.setMessages([{ ...note, meta: { ...target, failureStage: "私人路径", hubVersion: "0.1.14+私人标记" } }]);
    const write = vi.spyOn(navigator.clipboard, "writeText");
    if (mode === "async") write.mockRejectedValueOnce(new Error("denied"));
    else write.mockImplementationOnce(() => { throw new Error("denied"); });
    await dom.press(dom.named("复制排查说明"));
    const copy = dom.q('[role="status"] pre')?.textContent;
    expect(copy).toContain("Hub 版本未知");
    expect(copy).not.toContain("私人");
    expect(dom.clipboardWrites).toEqual([]);
  });
  it("offers one retry while the latest failure is visible and keeps the note actionable after dismissal", async () => {
    const h = await mountWorkbench({ renderMessages: true, targetedRetry: true });
    await h.setMessages(interrupted.slice(0, 2));
    await h.setLive({ busy: false, activeTools: [], queuedCount: 0,
      runFailure: { taskId: target.failureTaskId, sourceMessageId: target.sourceMessageId, reason: "interrupted" } });
    expect(h.getConv().runFailure?.desc.retryable).toBe(true);
    expect(document.body.textContent).not.toContain("继续回答");
    expect(document.body.textContent).not.toContain("回复中断");
    expect(document.body.textContent?.match(/查看原消息/g)).toHaveLength(1);
    expect(document.body.textContent?.match(/复制排查说明/g)).toHaveLength(1);
    await dom.press(dom.named("复制排查说明"));
    expect(dom.clipboardWrites[0]).toContain("根因未知");
    await dom.press(dom.named("关闭"));
    expect(document.body.textContent).toContain("继续回答");
    expect(document.body.textContent?.match(/回复中断/g)).toHaveLength(1);
    expect(document.body.textContent?.match(/复制排查说明/g)).toHaveLength(1);
  });
  it("joins an external error to the exact persisted notice, never another attempt on the same input", async () => {
    const h = await mountWorkbench({ renderMessages: true });
    const meta = { sourceMessageId: 11, failureStage: "external", path: "acp" };
    await h.setMessages([interrupted[0]!, { id: 12, role: "system_note", text: "第一次中断", meta },
      { id: 13, role: "system_note", text: "第二次中断", meta }]);
    const live = { busy: false, activeTools: [], queuedCount: 0 };
    const error = { reason: "interrupted", sourceMessageId: 11 };
    await h.setLive({ ...live, runFailure: error });
    expect(document.body.textContent).toContain("第一次中断");
    expect(document.body.textContent).toContain("第二次中断");
    await h.setLive({ ...live, runFailure: { ...error, noticeId: 13 } });
    expect(document.body.textContent).toContain("第一次中断");
    expect(document.body.textContent).not.toContain("第二次中断");
    expect(document.body.textContent?.match(/复制排查说明/g)).toHaveLength(2);
  });
  it("attributes a resumed answer only to its visible original question across history windows", async () => {
    const h = await mountWorkbench({ renderMessages: true, targetedRetry: true });
    const reply = { id: 15, role: "assistant" as const, text: "第一件事已核实", workspaceSourceMessageId: 11 };
    const quote = () => dom.q('[data-message-id="15"] [data-source-message-id="11"]');
    await h.setMessages([...interrupted, reply]);
    expect(quote()?.textContent).toContain("请核实第一件事");
    await h.setMessages([...interrupted.slice(1), reply]);
    expect(quote()).toBeNull();
  });

  it("retains partial text without guessing the outcome until the conversation and subscription recover", async () => {
    const idle = { busy: false, activeTools: [], queuedCount: 0 };
    const busy = { ...idle, busy: true, responseId: 4 };
    const h = await mountWorkbench({ renderMessages: true, live: busy });
    const note = "连接中断，回复状态待核实";
    expect(dom.q(".kulo-thinking-indicator")).toBeTruthy();
    await h.setConnection(false, false);
    expect(dom.q(".kulo-thinking-indicator")).toBeNull();
    expect(h.getConv().abort).toBeUndefined();
    expect(document.body.textContent).toContain(note);
    await h.setLive({ ...busy, streamingText: "先核对" });
    await h.setConnection(true, false);
    expect(document.body.textContent).toContain(note);
    expect(document.body.textContent).toContain("先核对");
    await h.setLoaded(false);
    await h.setConnection(true, true);
    expect(document.body.textContent).toContain(note);
    await h.setLoaded(true);
    expect(document.body.textContent).not.toContain(note);
    await h.setConnection(false, false);
    await h.setMessages([{ id: 2, role: "assistant", text: "先核对预算", responseId: 4 }]);
    await h.setLive(idle);
    await h.setConnection(true, true);
    expect(document.body.textContent).not.toContain(note);
    expect(document.body.textContent?.match(/先核对/g)).toHaveLength(1);
    expect(h.getConv().runFailure).toBeNull();
    expect(h.sendWsWithAck).not.toHaveBeenCalled();
  });
  it("keeps a published segment exactly once if the interruption note arrives before live clears", async () => {
    const busy = { busy: true, responseId: 42, streamingText: "已核实第一项", queuedCount: 0, activeTools: [] };
    const h = await mountWorkbench({ renderMessages: true, live: busy });
    const rows: ChatDisplayItem[] = [
      { id: 11, role: "user", text: "请核实两项" },
      { id: 12, role: "assistant", text: "已核实第一项", responseId: 42 },
      { id: 13, role: "system_note", text: "回复中断", meta: target },
    ];
    await h.setMessages(rows);
    await h.setConnection(false, false);
    expect(document.body.textContent?.match(/已核实第一项/g)).toHaveLength(1);
    expect(document.body.textContent?.match(/回复中断/g)).toHaveLength(1);
    expect(document.body.textContent).not.toContain("回复状态待核实");
    await h.setLive({ ...busy, responseId: 43 });
    expect(document.body.textContent).toContain("回复状态待核实");
    await h.setLive({ busy: false, activeTools: [], queuedCount: 0, runFailure: { reason: "interrupted", taskId: 9, sourceMessageId: 11 } });
    await h.setConnection(true, true);
    expect(document.body.textContent?.match(/已核实第一项/g)).toHaveLength(1);
    expect(document.body.textContent).toContain("回复生成意外中断");
    expect(document.body.textContent).not.toContain("回复中断");
    expect(h.sendWsWithAck).not.toHaveBeenCalled();
  });

  it("follows a second send while busy when the message window stays the same length", async () => {
    const h = await mountWorkbench({ live: { busy: true, activeTools: [], queuedCount: 0 } });
    const first: ChatDisplayItem = { id: 2, role: "user", text: "第一条" };
    await h.setMessages([{ id: 1, role: "assistant", text: "历史" }, first]);
    const scroll = document.querySelector<HTMLElement>(".mc-chat-scroll")!;
    let top = 200;
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1200 }, clientHeight: { value: 400 },
      scrollTop: { get: () => top, set: (v: number) => { top = Math.min(v, 800); } },
    });
    await act(async () => h.getConv().onScroll());
    await h.typeText("补充一句");
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).toMatchObject({ type: "chat.send", content: "补充一句" });
    await h.setMessages([first, { id: -3, role: "user", text: "补充一句", delivery: "queued" }]);
    expect(scroll.scrollTop).toBe(800);
  });

  it("follows delayed message growth until the reader scrolls up", async () => {
    const observers = new Map<Element, () => void>();
    vi.spyOn(globalThis, "ResizeObserver").mockImplementation(class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(el: Element) { observers.set(el, () => this.callback([], this)); }
      unobserve(el: Element) { observers.delete(el); }
      disconnect() { observers.clear(); }
    });
    const h = await mountWorkbench({ live: { busy: true, activeTools: [], queuedCount: 0 } });
    const scroll = document.querySelector<HTMLElement>(".mc-chat-scroll")!;
    const resize = observers.get(scroll.firstElementChild!)!;
    let height = 1200, top = 800;
    Object.defineProperties(scroll, {
      scrollHeight: { get: () => height }, clientHeight: { value: 400 },
      scrollTop: { get: () => top, set: (v: number) => { top = Math.min(v, height - 400); } },
    });
    resize();
    height += 24;
    resize();
    expect(scroll.scrollTop).toBe(824);
    scroll.scrollTop = 200;
    await act(async () => h.getConv().onScroll());
    height += 80;
    resize();
    expect(scroll.scrollTop).toBe(200);
  });

  it("auto-loads earlier messages on scrolling near top in both live view and located history window", async () => {
    let height = 2000, top = 1200;
    let h!: Awaited<ReturnType<typeof mountWorkbench>>;
    h = await mountWorkbench({
      renderMessages: true,
      canLoadHistory: true,
      historyCursor: 20,
      onLoadEarlier: async (loadOpts) => {
        loadOpts?.beforeCommit?.();
        height = 3100;
        await h.setMessages([
          { id: 10, role: "user", text: "更早的提问" },
          { id: 20, role: "user", text: "最近的提问" },
        ]);
      },
    });
    await h.setMessages([{ id: 20, role: "user", text: "最近的提问" }]);
    const scroll = document.querySelector<HTMLElement>(".mc-chat-scroll")!;
    Object.defineProperties(scroll, {
      scrollHeight: { get: () => height, configurable: true },
      clientHeight: { value: 800, configurable: true },
      scrollTop: { get: () => top, set: (v: number) => { top = v; }, configurable: true },
    });

    // At the bottom of an overflowing chat, nothing is fetched yet.
    await act(async () => h.getConv().onScroll());
    expect(h.loadEarlierMessages).not.toHaveBeenCalled();

    // Scrolling near the top triggers automatic history loading and preserves scroll offset.
    top = 120;
    await act(async () => {
      h.getConv().onScroll();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.loadEarlierMessages).toHaveBeenCalledTimes(1);
    expect(top).toBe(1220);

    // Located history window mode also auto-loads older pages on scroll and clears hasMore when exhausted.
    const prevScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const winSpy = vi.spyOn(kuloRest, "getTopicMessageWindow").mockResolvedValue({
        topicId: "root", conversationId: 1, messageId: 50,
        messages: [{ id: 50, role: "user", text: "定位消息" }],
        beforeEntryId: 50, hasMore: true,
      });
      const histSpy = vi.spyOn(kuloRest, "getTopicHistory").mockResolvedValue({
        conversationId: 1,
        messages: [{ id: 40, role: "user", text: "窗口更早消息" }],
        hasMore: false,
      });
      top = 600;
      await act(async () => {
        h.getConv().navigate({ topicId: "root", messageId: 50 });
        await Promise.resolve();
        await Promise.resolve();
      });
      // Wait for nav.jump's scrollIntoView rAF and the follow-up chatNavRef release rAF.
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined))));
      });
      expect(winSpy).toHaveBeenCalledWith("root", 50, expect.any(AbortSignal));
      expect(h.getConv().canLoadHistory).toBe(true);
      expect(histSpy).not.toHaveBeenCalled();

      top = 60;
      await act(async () => {
        h.getConv().onScroll();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(histSpy).toHaveBeenCalledWith("root", 50);
      expect(h.getConv().messages.map((m) => m.id)).toEqual([40, 50]);
      expect(h.getConv().canLoadHistory).toBe(false);
    } finally {
      Element.prototype.scrollIntoView = prevScrollIntoView;
    }
  });

  it("binds voice selection to the current group revision and membership", async () => {
    const h = await mountWorkbench({ member: "coder" });
    const conv = h.getConv();
    const target = { ...await conv.voiceTarget(), callee: { id: "coder", name: "Coder" } };
    expect(target).toMatchObject({ groupRevision: 1, topicId: "team" });
    expect(conv.composerProps.voiceCallTarget).toMatchObject({ groupRevision: 1, topicId: "team" });
    expect(() => conv.composerProps.checkVoiceTarget(target)).not.toThrow();
    expect(() => conv.composerProps.checkVoiceTarget({ ...target, callee: undefined })).toThrow("重新选择");
    await h.replaceMember("other");
    expect(() => h.getConv().composerProps.checkVoiceTarget(target)).toThrow("重新选择");
  });

  it("centers a newly created conversation while awaiting its first snapshot only", async () => {
    const h = await mountWorkbench({ member: "coder" });
    await h.setLoaded(false);
    await act(async () => h.getConv().openTopic("root"));
    expect(h.getConv().sceneReady).toBe(false);
    await act(async () => h.getConv().openTopic("team", "created"));
    expect(h.getConv().submissionSlice.activeTopicId).toBe("team");
    expect(h.getConv().sceneReady).toBe(true);
    await h.setLoaded(true);
    expect(h.getConv().sceneReady).toBe(true);
    await h.setLoaded(false);
    expect(h.getConv().sceneReady).toBe(false);
  });

  it("keeps the composer available, targeting controls only at the chosen execution", async () => {
    const busy = { busy: true, activeTools: [], queuedCount: 0 };
    const a = { ...busy, author: { id: "kulo", name: "Kulo" }, workspaceTurnId: "turn-a" };
    const b = { ...busy, author: { id: "coder", name: "Coder" }, workspaceTurnId: "turn-b" };
    const failed = { ...b, busy: false, runFailure: { reason: "interrupted" }, workspaceTurnId: "turn-c" };
    const h = await mountWorkbench({ member: "coder", live: { ...a, workspaceTurns: [a, b, failed] } });
    expect(h.getConv().abort).toBeUndefined();
    expect(dom.q('[aria-label="停止生成"]')).toBeNull();
    await h.typeText("@");
    await dom.click("Coder", '[role="option"]');
    await h.typeText("@Coder 再核一下报名人数");
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).toMatchObject({ type: "chat.send", topicId: "team", workspaceMentions: [{ id: "coder" }] });
    const control = h.getConv().msgListProps.onWorkspaceControl;
    await control("chat.abort", "turn-b");
    await control("chat.retry", "turn-c");
    await expect(control("chat.abort", "expired")).rejects.toThrow();
    expect(h.sendWsWithAck.mock.calls.map(([msg]) => msg)).toEqual([
      { type: "chat.abort", topicId: "team", expectedConversationId: 3, expectedWorkspaceTurnId: "turn-b" },
      { type: "chat.retry", topicId: "team", expectedConversationId: 3, expectedWorkspaceTurnId: "turn-c" },
    ]);
  });

  it("keeps a single stop bound to the foreground turn even with a stale legacy projection", async () => {
    const active = { busy: true, activeTools: [], queuedCount: 0, author: { id: "coder", name: "Coder" }, workspaceTurnId: "new" };
    const h = await mountWorkbench({ member: "coder", live: { ...active, workspaceTurnId: "old", workspaceTurns: [active] } });
    await dom.press(dom.named("停止生成"));
    expect(h.sendWsWithAck).toHaveBeenCalledWith({
      type: "chat.abort", topicId: "team", expectedConversationId: 3, expectedWorkspaceTurnId: "new",
    });
  });

  const project: ProjectView = {
    id: "p", name: "Alpha", deviceId: "mac", deviceName: "Mac", directoryId: "d", workspaceDir: "/projects/a",
    revision: 1, grantRevision: 1, notes: "", availability: "ready", createdAt: 1, updatedAt: 1,
  };

  it("captures only the rendered speech at send time in the durable envelope", async () => {
    const captureSeenSpeech = vi.fn(() => [10, 11]);
    const h = await mountWorkbench({ captureSeenSpeech });
    await h.typeText("慢一点");
    expect(captureSeenSpeech).not.toHaveBeenCalled();
    await h.pressEnter();
    expect(captureSeenSpeech).toHaveBeenCalledOnce();
    expect(h.enqueued[0]?.envelope).toMatchObject({
      type: "chat.send", requestId: expect.any(String), content: "慢一点", seenSpeechIds: [10, 11],
    });
  });

  it("sends the same literal @text in a group and in private without assigning a member", async () => {
    const h = await mountWorkbench({ member: "original" });
    const text = "@Coder 我没再@你了，@全员 me@Coder.net";
    await h.typeText(text);
    expect(dom.q(".kulo-mention-label")).toBeNull();
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).toMatchObject({ content: text, expectedWorkspaceRevision: 1 });
    expect(h.enqueued[0]?.envelope).not.toHaveProperty("workspaceMentions");
    await act(async () => h.getConv().openTopic("root"));
    await h.typeText("@");
    expect(dom.q('[role="listbox"]')).toBeNull();
    await h.typeText(text);
    await h.pressEnter();
    expect(h.enqueued[1]?.envelope).toMatchObject({ topicId: "root", content: text });
    expect(h.enqueued[1]?.envelope).not.toHaveProperty("workspaceMentions");
  });

  it("pins only picked group mentions to UTF-16 positions and the membership at composition", async () => {
    const h = await mountWorkbench({ member: "original", captureSeenSpeech: () => [11] });
    await h.typeText("  👋 @");
    await dom.click("Kulo", '[role="option"]');
    await h.typeText("  👋 @Kulo 让 ＠");
    await dom.click("Coder", '[role="option"]');
    await h.typeText("  👋 @Kulo 让 @Coder 再看看 @Coder ");
    await act(async () => h.getConv().openTopic("root"));
    expect(dom.q(".kulo-mention-label")).toBeNull();
    await act(async () => h.getConv().openTopic("team"));
    expect(dom.qa(".kulo-mention-label").map(el => el.textContent)).toEqual(["@Kulo", "@Coder"]);
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).not.toHaveProperty("seenSpeechIds");
    expect(h.enqueued[0]?.envelope).toMatchObject({
      type: "chat.send", topicId: "team", content: "👋 @Kulo 让 @Coder 再看看 @Coder", expectedWorkspaceRevision: 1,
      workspaceMentions: [{ id: "kulo", name: "Kulo", start: 3, end: 8 }, { id: "original", name: "Coder", start: 11, end: 17 }],
    });
    expect(dom.q(".kulo-mention-label")).toBeNull();
    await h.typeText("  👋 @Kulo 让 @Coder 再看看 @Coder ");
    await h.pressEnter();
    expect(h.enqueued[1]?.envelope).not.toHaveProperty("workspaceMentions");
  });

  it("restores a failed explicit mention before a new draft with another pick and identically typed names", async () => {
    const record = failedGroupSend(4, "@Coder @Coder");
    if (record.envelope.type !== "chat.send") throw new Error("bad fixture");
    const picked = { id: "original", name: "Coder", start: 7, end: 13 };
    record.envelope.expectedWorkspaceRevision = 1;
    record.envelope.workspaceMentions = [picked];
    const h = await mountWorkbench({ member: "original", initialOutbox: [record], renderMessages: true });
    expect(dom.qa(".kulo-chat-mention-label").map(el => el.textContent)).toEqual(["@Coder"]);
    await h.typeText("@");
    await dom.click("Kulo", '[role="option"]');
    const [item] = h.getConv().msgListProps.pendingSubmissions;
    await act(async () => h.getConv().recoverSub(item!));
    expect(h.textarea().value).toBe("@Coder @Coder\n@Kulo");
    expect(dom.qa(".kulo-mention-label").map(el => el.textContent)).toEqual(["@Coder", "@Kulo"]);
    await h.typeText("  @Coder @Coder\n@Kulo", 2);
    await h.typeText("  @Coder @Coder\n@Kulo  ");
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).toMatchObject({
      content: "@Coder @Coder\n@Kulo", workspaceMentions: [picked, { id: "kulo", name: "Kulo", start: 14, end: 19 }],
    });
    expect(h.enqueued[0]?.metadata).toMatchObject({ replacesFailed: { id: record.id, sequence: 4, scope: record.scope } });
  });

  it("drops a deleted pick and does not revive it when the identical name is typed", async () => {
    const h = await mountWorkbench({ member: "original" });
    await h.typeText("@");
    await dom.click("Coder", '[role="option"]');
    await h.typeText("@Cder ", 2);
    await h.typeText("@Coder ", 3);
    expect(dom.q(".kulo-mention-label")).toBeNull();
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).toMatchObject({ content: "@Coder" });
    expect(h.enqueued[0]?.envelope).not.toHaveProperty("workspaceMentions");
  });

  it("keeps a draft local if a member is deleted and replaced under the same name", async () => {
    const h = await mountWorkbench({ member: "original" });
    await h.typeText("@");
    await dom.click("Coder", '[role="option"]');
    await h.typeText("@Coder 检查");
    await h.replaceMember("replacement");
    await h.typeText("@Coder 检查设置");
    await h.pressEnter();
    expect(h.enqueued).toHaveLength(0);
    expect(h.textarea().value).toBe("@Coder 检查设置");
    expect(h.getActionError()).toContain("重新点名");
    await h.typeText("检查设置");
    await h.typeText("@");
    await dom.click("Coder", '[role="option"]');
    await h.typeText("@Coder 检查设置");
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).toMatchObject({
      expectedWorkspaceRevision: 2, workspaceMentions: [{ id: "replacement", name: "Coder", start: 0, end: 6 }],
    });
  });

  it("keeps a cold-start draft local while the Hub's chat configuration is unknown", async () => {
    const h = await mountWorkbench({ loadingSettings: true });
    await h.typeText("先保留在输入框");
    await h.pressEnter();
    expect(h.enqueued).toHaveLength(0);
    expect(h.textarea().value).toBe("先保留在输入框");
  });

  it("keeps an unauthorized project draft private before titles, side questions, images and voice uploads", async () => {
    const create = vi.spyOn(kuloRest, "createTopic").mockRejectedValue(new Error("unexpected request"));
    const onSideQuestionSubmit = vi.fn(() => true);
    const h = await mountWorkbench({ project: { ...project, availability: "unavailable" }, onSideQuestionSubmit });
    await h.typeText("/btw 留在草稿");
    await h.pressEnter();
    expect(onSideQuestionSubmit).not.toHaveBeenCalled();
    expect(h.textarea().value).toBe("/btw 留在草稿");
    await act(() => { h.getConv().submissionSlice.topicDrafts.start(project.id); });
    await h.typeText("请核对项目状态");
    await h.pressEnter();
    expect(create).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(0);
    expect(h.getActionError()).toContain("授权");
    expect(h.textarea().value).toBe("请核对项目状态");
    await h.enqueueImage();
    expect(h.getConv().composerProps.attachments[0]).toMatchObject({ status: "error", error: expect.stringContaining("授权") });
    await expect(h.getSub().transcribeVoice({ id: "rec", duration: 1, file: new File(["test"], "sample.webm") },
      { signal: new AbortController().signal, onProgress: vi.fn() })).rejects.toThrow("授权");
    await expect(h.getSub().sendVoice({ id: "rec-send", duration: 2, file: new File(["test"], "sample.webm") },
      { signal: new AbortController().signal, onProgress: vi.fn() })).rejects.toThrow("授权");
    expect(kuloRest.uploadFile).not.toHaveBeenCalled();
  });

  it("uploads and sends a direct voice message without clearing an existing text draft", async () => {
    const h = await mountWorkbench();
    await h.typeText("未发出的文字草稿");
    const voiceAsset = {
      id: "voice-1", name: "语音消息.webm", kind: "audio" as const, presentation: "voice" as const,
      mimeType: "audio/webm", size: 256, url: "/api/uploads/voice-1", recordedDuration: 2.4,
    };
    const upload = vi.spyOn(kuloRest, "uploadFile").mockResolvedValue(voiceAsset);
    await act(async () => {
      await h.getSub().sendVoice(
        { id: "rec-voice-1", duration: 2.4, file: new File(["audio"], "语音消息.webm", { type: "audio/webm" }) },
        { signal: new AbortController().signal, onProgress: vi.fn() },
      );
    });
    expect(upload).toHaveBeenCalledWith(expect.any(File), "语音消息.webm", expect.objectContaining({
      presentation: "voice", recordedDuration: 2.4, idempotencyKey: "rec-voice-1",
    }));
    expect(h.enqueued.map(({ envelope }) => envelope)).toEqual([
      expect.objectContaining({ type: "chat.send", content: "", attachments: [voiceAsset] }),
    ]);
    expect(h.textarea().value).toBe("未发出的文字草稿");
  });

  it("rejects a project topic still pinned to another device and keeps the text editable", async () => {
    const h = await mountWorkbench({ project, targetDeviceId: "other" });
    await h.typeText("pending");
    await h.pressEnter();
    expect(h.enqueued).toHaveLength(0);
    expect(h.getActionError()).toContain("设备");
    expect(h.textarea().value).toBe("pending");
  });

  it("preserves a typed draft after rebinding and sends only once the author edits it under the new grant", async () => {
    const h = await mountWorkbench({ project });
    await h.typeText("old draft");
    await h.setProject({ ...project, grantRevision: 2 });
    await h.pressEnter();
    expect(h.enqueued).toHaveLength(0);
    expect(h.getActionError()).toContain("变更");
    expect(h.textarea().value).toBe("old draft");
    await h.typeText("edited draft");
    await h.pressEnter();
    expect(h.enqueued.map(({ envelope }) => envelope)).toEqual([expect.objectContaining({ topicId: "a", content: "edited draft" })]);
  });

  it("sends image + text together on the first Enter when text is typed after uploading the image", async () => {
    const h = await mountWorkbench();
    const img = makeImageAttachment("img-1", "chat-shot.png");
    await h.enqueueImage(img);

    const rendersBeforeTyping = h.getShellRenders();
    const msg = "我后来又问他了。你是不是没有读取到我的聊天记录？";
    await h.typeText(msg);
    // Confirm the shell did not re-render on keystrokes (exact condition that broke the spread getter).
    expect(h.getShellRenders()).toBe(rendersBeforeTyping);

    await h.pressEnter();

    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]!.envelope).toMatchObject({
      type: "chat.send",
      topicId: "root",
      content: msg,
      attachments: [img],
    });
    expect(h.textarea().value).toBe("");
    expect(h.getConv().composerProps.attachments).toEqual([]);
  });

  it("sends full text + image when text is extended or deleted after image upload without shell re-render", async () => {
    const h = await mountWorkbench();
    const img1 = makeImageAttachment("img-1", "a.png");
    await h.typeText("前半句");
    await h.enqueueImage(img1);
    await h.typeText("前半句，还有后半句");
    await h.pressEnter();

    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]!.envelope).toMatchObject({
      type: "chat.send",
      content: "前半句，还有后半句",
      attachments: [img1],
    });
    expect(h.textarea().value).toBe("");

    // Also verify deleting text after image upload sends ONLY the image (not stale deleted text).
    const img2 = makeImageAttachment("img-2", "b.png");
    await h.typeText("不要发出去的旧字");
    await h.enqueueImage(img2);
    await h.typeText("");
    await h.pressEnter();

    expect(h.enqueued).toHaveLength(2);
    expect(h.enqueued[1]!.envelope).toMatchObject({
      type: "chat.send",
      content: "",
      attachments: [img2],
    });
  });

  it("sends pure text on the very first Enter even without any prior shell re-render", async () => {
    const h = await mountWorkbench();
    const rendersBefore = h.getShellRenders();
    await h.typeText("单次按回车发送纯文字");
    expect(h.getShellRenders()).toBe(rendersBefore);

    await h.pressEnter();

    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]!.envelope).toMatchObject({
      type: "chat.send",
      content: "单次按回车发送纯文字",
    });
    expect(h.textarea().value).toBe("");
  });

  it("intercepts /btw typed after inserting an image instead of sending the image to main chat", async () => {
    const onSideQuestionSubmit = vi.fn(async () => true);
    const h = await mountWorkbench({ onSideQuestionSubmit });
    await h.enqueueImage(makeImageAttachment("img-btw", "btw.png"));
    await h.typeText("/btw 这张图怎么回事");
    await h.pressEnter();

    expect(h.enqueued).toHaveLength(0);
    expect(onSideQuestionSubmit).not.toHaveBeenCalled();
    expect(h.getActionError()).toContain("支线提问暂不支持附件");
  });

  it("allows immediate Enter send after inserting side-question draft via setCurrentDraft", async () => {
    const h = await mountWorkbench();
    await h.typeText("第一条消息");
    await h.pressEnter();
    expect(h.enqueued).toHaveLength(1);

    await act(async () => {
      h.getConv().setCurrentDraft((cur) => formatSideQuestionInsertDraft("支线结论", cur));
    });
    expect(h.textarea().value).toContain("> 支线结论");

    await h.pressEnter();
    expect(h.enqueued).toHaveLength(2);
    expect(h.enqueued[1]!.envelope).toMatchObject({
      type: "chat.send",
      content: "> 支线结论",
    });
  });

  it("allows immediate resend after root_conversation_rotated restores an unsent message with the same attachment localId", async () => {
    const h = await mountWorkbench();
    const img = makeImageAttachment("img-rot", "rot.png");
    await h.enqueueImage(img);
    const draftAtts = [...h.getConv().composerProps.attachments];
    await h.typeText("轮换前的图文");
    await h.pressEnter();
    expect(h.enqueued).toHaveLength(1);

    const sentEnv = h.enqueued[0]!.envelope as Extract<ClientToHubMessage, { type: "chat.send" }>;
    const failedRec: ReliableOutboxRecord = {
      id: sentEnv.requestId!,
      sequence: 1,
      scope: "scope-1",
      envelope: { ...sentEnv, topicId: sentEnv.topicId ?? "root", requestId: sentEnv.requestId!, whenBusy: sentEnv.whenBusy ?? "steer" },
      metadata: {
        topicId: "root",
        draftKey: "topic:root",
        rawUserText: "轮换前的图文",
        draftAttachments: draftAtts,
      },
      state: "failed",
      errorCode: "root_conversation_rotated",
      createdAt: Date.now(),
      attempt: 1,
      nextAttemptAt: 0,
    };

    await h.setOutbox([failedRec]);
    expect(h.textarea().value).toBe("轮换前的图文");
    expect(h.getConv().composerProps.attachments).toHaveLength(1);

    await h.pressEnter();
    expect(h.enqueued).toHaveLength(2);
    expect(h.enqueued[1]!.envelope).toMatchObject({
      type: "chat.send",
      content: "轮换前的图文",
      attachments: [img],
    });
  });

  it("blocks submitMessage when an attachment failed to upload instead of silently dropping it", async () => {
    const h = await mountWorkbench();
    vi.spyOn(kuloRest, "ensureMediaSession").mockResolvedValue({
      expiresAt: Date.now() + 60_000,
      limits: { imageBytes: 25e6, audioBytes: 50e6, videoBytes: 250e6, fileBytes: 25e6, messageBytes: 300e6, maxAttachments: 16 },
    });
    vi.spyOn(kuloRest, "uploadFile").mockRejectedValue(new Error("upload boom"));
    await act(async () => {
      h.getConv().composerProps.onEnqueueFiles([makeFakeImageFile("broken.png")]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.getConv().composerProps.attachments[0]?.status).toBe("error");

    await h.typeText("带失败附件的文字");
    await act(async () => {
      await h.getSub().submitMessage();
    });
    expect(h.enqueued).toHaveLength(0);
  });

  it("opens one failure menu beside the message, retries the same request, edits and confirms deletion", async () => {
    const h = await mountWorkbench({ member: "neon", initialOutbox: [failedGroupSend(1)], renderMessages: true });
    const label = "发送失败：朋友们好啊";
    const trigger = dom.named(label);
    expect(trigger.closest(".kulo-chat-content-presence")?.querySelector(".kulo-chat-user-text")).toBeTruthy();
    expect(document.querySelectorAll(".kulo-chat-send-failure")).toHaveLength(1);
    expect(document.querySelector(".kulo-bubble-delivery")).toBeNull();
    await dom.click(label);
    expect(dom.q('[data-slot="dropdown-popover"]').textContent).toContain("请用 @ 点名");
    await dom.click("重发", '[role="menuitem"]');
    expect(h.retryQueuedWs).toHaveBeenCalledExactlyOnceWith("group-1", "scope-1");
    expect(h.enqueued).toHaveLength(0);
    await dom.click(label);
    await dom.click("编辑", '[role="menuitem"]');
    expect(h.textarea().value).toBe("朋友们好啊");
    await dom.click(label);
    await dom.click("删除", '[role="menuitem"]');
    expect(h.discarded).toEqual([]);
    await dom.click("删除", "button", dom.q('[role="alertdialog"]'));
    expect(h.discarded).toEqual(["group-1"]);
    expect(document.querySelector(".kulo-chat-send-failure")).toBeNull();
  });

  it("keeps edit and delete on an attachment-only failure that cannot be replayed", async () => {
    const record = { ...failedGroupSend(1, ""), errorCode: "request_intent_conflict" };
    await mountWorkbench({ member: "neon", initialOutbox: [record], renderMessages: true });
    await dom.click("发送失败：shot.png");
    expect(dom.qa('[role="menuitem"]').map(el => el.textContent)).toEqual(["编辑", "删除"]);
  });

  it("clears only failed chat sends from an explicitly deleted group after the Hub confirms", async () => {
    const h = await mountWorkbench({ member: "neon", initialOutbox: [
      failedGroupSend(1), failedGroupSend(2), { ...failedGroupSend(3), state: "queued" }, { ...failedGroupSend(4), state: "sending" },
      { ...failedGroupSend(5), envelope: { type: "chat.send", topicId: "root", requestId: "group-5", content: "保留" } },
      { ...failedGroupSend(6), envelope: { type: "ticket.steer", ticketId: "t", commandId: "group-6", text: "任务" }, metadata: { topicId: "team" } },
    ] });
    const remove = vi.spyOn(kuloRest, "deleteTopic").mockRejectedValueOnce(new Error("删除失败"));
    await act(async () => { await expect(h.getConv().deleteTopic("team")).rejects.toThrow("删除失败"); });
    expect(h.discarded).toEqual([]);
    remove.mockResolvedValueOnce({ deleted: "team", topics: [] });
    await act(async () => { await h.getConv().deleteTopic("team"); });
    expect(h.discarded).toEqual(["group-1", "group-2"]);
    expect(h.textarea().value).toBe("");
  });

  it("cleans up previous and remote deletions once per missing topic without touching another chat's draft", async () => {
    const history = vi.spyOn(kuloRest, "getTopicHistory").mockRejectedValue(new KuloApiError(404, "已删除", "topic_deleted"));
    const h = await mountWorkbench();
    await h.typeText("已有草稿");
    await h.setOutbox([failedGroupSend(1), failedGroupSend(2), { ...failedGroupSend(3), scope: "other" }]);
    expect(history).toHaveBeenCalledExactlyOnceWith("team", 1);
    expect(h.discarded).toEqual(["group-1", "group-2"]);
    expect(h.getConv().msgListProps.pendingSubmissions.map(r => r.outboxScope)).toEqual(["other"]);
    expect(h.textarea().value).toBe("已有草稿");
    expect(h.getConv().composerProps.attachments).toEqual([]);
    expect(h.getConv().composerProps.replyTo).toBeUndefined();
    expect(h.enqueued).toHaveLength(0);
  });

  it.each([
    new KuloApiError(404, "未找到", "topic_not_found"),
    new KuloApiError(403, "受限", "project_access_denied"),
    new Error("连接失败"),
  ])("keeps failures when the Hub cannot confirm a deletion (%s)", async error => {
    const history = vi.spyOn(kuloRest, "getTopicHistory").mockRejectedValue(error);
    const h = await mountWorkbench({ initialOutbox: [failedGroupSend(1)] });
    await h.setOutbox([failedGroupSend(1), failedGroupSend(2)]);
    expect(history).toHaveBeenCalledTimes(1);
    expect(h.discarded).toEqual([]);
    expect(h.getConv().topError).toBeNull();
    expect(h.getConv().messages).toHaveLength(0);
  });

  it("ignores stale confirmation if a group is visible again", async () => {
    let reject!: (e: Error) => void;
    const history = vi.spyOn(kuloRest, "getTopicHistory").mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    const h = await mountWorkbench({ initialOutbox: [failedGroupSend(1)] });
    await h.replaceMember("neon");
    await act(async () => reject(new KuloApiError(404, "已删除", "topic_deleted")));
    expect(h.discarded).toEqual([]);
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("does not probe failures before receiving the topic list", async () => {
    const history = vi.spyOn(kuloRest, "getTopicHistory");
    const h = await mountWorkbench({ initialOutbox: [failedGroupSend(1)], topicsLoaded: false });
    expect(history).not.toHaveBeenCalled();
    expect(h.discarded).toEqual([]);
  });

  it("removes just the selected failure and unlinks its edit without losing the draft", async () => {
    const h = await mountWorkbench({ member: "neon", initialOutbox: [failedGroupSend(1), failedGroupSend(2, "另一条")] });
    const [one, two] = h.getConv().msgListProps.pendingSubmissions;
    await act(async () => { h.getConv().recoverSub(one!); });
    expect(h.getConv().msgListProps.isEditingSubmission(one!)).toBe(true);
    expect(h.getConv().msgListProps.isEditingSubmission(two!)).toBe(false);
    expect(h.getConv().composerProps.attachments).toHaveLength(1);
    expect(h.getConv().composerProps.replyTo?.messageId).toBe(12);
    await h.typeText("修改过的草稿");
    h.discardFailedWs.mockRejectedValueOnce(new Error("写入失败"));
    await act(async () => { await expect(h.getConv().msgListProps.onDeleteSubmission(one!)).rejects.toThrow("写入失败"); });
    expect(h.getConv().msgListProps.isEditingSubmission(one!)).toBe(true);
    await act(async () => { await h.getConv().msgListProps.onDeleteSubmission(one!); });
    expect(h.discardFailedWs).toHaveBeenCalledWith("group-1", "scope-1", 1);
    expect(h.getConv().msgListProps.isEditingSubmission(one!)).toBe(false);
    expect(h.getConv().msgListProps.pendingSubmissions.map(s => s.rawUserText)).toEqual(["另一条"]);
    expect(h.textarea().value).toBe("修改过的草稿");
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).toMatchObject({ type: "chat.send", topicId: "team", content: "修改过的草稿" });
    expect(h.enqueued[0]?.metadata).not.toHaveProperty("replacesFailed");
  });

  it("keeps editingSubmissionRef while attachments remain and clears it only when both text and attachments are cleared", async () => {
    const h = await mountWorkbench();
    const img = makeImageAttachment("img-rec", "rec.png");
    const attDraft: DraftAttachment = { localId: "draft-rec-1", status: "ready", ...img, attachment: img };
    const failedSub: PendingSubmissionBackup = {
      topicId: "root",
      draftKey: "topic:root",
      rawUserText: "失败的图文",
      draftAttachments: [attDraft],
      state: "failed",
      localMessageId: -1,
      localSequence: 7,
      outboxScope: "scope-1",
      createdAt: Date.now(),
      envelope: { type: "chat.send", topicId: "root", content: "失败的图文", requestId: "req-fail-1", whenBusy: "steer", attachments: [img] },
    };

    await act(async () => {
      h.getConv().recoverSub(failedSub);
    });
    expect(h.getConv().submissionSlice.editingSubmissionRef.current.has("topic:root")).toBe(true);

    // Clearing only the text while keeping the image must retain replacesFailed tracking.
    await h.typeText("");
    expect(h.getConv().submissionSlice.editingSubmissionRef.current.has("topic:root")).toBe(true);

    // Removing the last remaining attachment when text is empty clears replacesFailed tracking.
    await act(async () => {
      h.getConv().composerProps.onRemoveAttachment("draft-rec-1");
    });
    expect(h.getConv().submissionSlice.editingSubmissionRef.current.has("topic:root")).toBe(false);
  });

  it("opens one unrestricted picker directly and queues mixed attachments together", async () => {
    const enqueue = vi.fn();
    await dom.mount(
      <KuloComposer draftText="" onDraftTextChange={noop} connected attachments={[]}
        onEnqueueFiles={enqueue} onRemoveAttachment={noop} onSubmit={noop} />,
    );
    const inputs = dom.qa<HTMLInputElement>('input[type="file"]');
    expect(inputs).toHaveLength(1);
    const picker = inputs[0]!;
    expect(picker.multiple).toBe(true);
    expect(picker.hasAttribute("accept")).toBe(false);
    const open = vi.spyOn(picker, "click");
    await dom.click("添加附件");
    expect(open).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();

    const files = [makeFakeImageFile(), new File(["clip"], "clip.mp4"), new File(["doc"], "note.pdf")];
    Object.defineProperty(picker, "files", { value: files });
    picker.value = "shot.png";
    await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(enqueue.mock.calls).toEqual([[files]]);
    expect(picker.value).toBe("");
  });

  it("guards Escape reply cancellation against IME composition keyCode 229", async () => {
    const onCancelReply = vi.fn();
    await dom.mount(
      <KuloComposer
        draftText=""
        onDraftTextChange={vi.fn()}
        attachments={[]}
        onEnqueueFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSubmit={vi.fn()}
        connected
        allowVoice={false}
        replyTo={{ messageId: 1, role: "assistant", text: "你好" }}
        onCancelReply={onCancelReply}
      />,
    );
    const root = document.querySelector<HTMLElement>(".kulo-composer")!;
    await act(async () => {
      root.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
        key: "Escape",
        keyCode: 229,
        isComposing: false,
      }));
    });
    expect(onCancelReply).not.toHaveBeenCalled();

    await act(async () => {
      root.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
        key: "Escape",
        keyCode: 27,
        isComposing: false,
      }));
    });
    expect(onCancelReply).toHaveBeenCalledTimes(1);
  });
});
