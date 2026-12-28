import { act, useRef, useState } from "react";
import { formatSideQuestionInsertDraft, type ChatAttachment, type ClientToHubMessage, type LiveStreamState, type ProjectView, type TopicSummary } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeSettings, makeTopic } from "../../../test/helpers/fixtures";
import { kuloRest } from "../../kulo-api";
import { KuloComposer, type DraftAttachment } from "../../kulo-composer";
import { setLanguage } from "../../kulo-i18n";
import { useConversationState } from "../shell/use-conversation-state";
import type { HubConnection } from "../shell/use-workbench-state";
import type { PendingSubmissionBackup, ReliableOutboxRecord } from "./reliable-outbox";
import { useChatSubmission } from "./use-chat-submission";

const dom = createDomHarness();

function makeImageAttachment(id = "img-1", name = "shot.png"): ChatAttachment {
  return { id, name, mimeType: "image/png", size: 128, kind: "image", url: `/api/uploads/${id}` };
}

function makeFakeImageFile(name = "shot.png"): File {
  const f = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }) as File;
  Object.defineProperty(f, "name", { value: name });
  return f;
}

describe("KuloComposer + useConversationState + useChatSubmission wiring", () => {
  beforeAll(async () => {
    await dom.setup();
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
    loadingSettings?: boolean;
    member?: string;
    live?: LiveStreamState;
    project?: ProjectView;
    targetDeviceId?: string;
    captureSeenSpeech?: () => number[];
    onSideQuestionSubmit?: (q: string) => Promise<boolean> | boolean;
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
    let subApi!: ReturnType<typeof useChatSubmission>;
    let setMembership!: (id: string) => void;
    let setOutboxExternal!: (next: ReliableOutboxRecord[]) => void;
    let setProjectExternal!: (next: ProjectView) => void;

    const clearError = vi.fn();
    const sendWsWithAck = vi.fn(async (_input: ClientToHubMessage) => ({}));
    const waitForQueuedAck = vi.fn(async () => ({}));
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
    const discardFailedWs = vi.fn(async (id: string) => {
      discarded.push(id);
    });

    function Harness() {
      shellRenders++;
      const [topics, setTopics] = useState<TopicSummary[]>(opts.project || opts.member ? [rootTopic, activeTopic] : [rootTopic]);
      const [activeTopicId, selectTopic] = useState(activeTopic.id);
      const [conversationLoaded, setLoaded] = useState(true);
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
        connected: true,
        settings: opts.loadingSettings ? null : makeSettings(),
        outboxReady: true,
        deliveryScope: "scope-1",
        activeTopicId,
        topics,
        setTopics,
        projects: activeProject ? [activeProject] : [],
        messages: [],
        assistantItems: [], tickets: [],
        newMessageIds: new Set<number>(),
        conversationLoaded,
        canLoadHistory: false,
        historyLoading: false,
        showProcess: false,
        live: opts.live ?? { busy: false, activeTools: [], queuedCount: 0 },
        subscriptionsReady: true,
        lastError: null,
        outboxRecords,
        clearError,
        selectTopic,
        enqueueWs,
        retryQueuedWs: vi.fn(),
        waitForQueuedAck,
        removeAcceptedWs: vi.fn(async () => {}),
        discardFailedWs,
        sendWsWithAck,
        loadEarlierMessages: vi.fn(async () => {}),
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
        ...conv.submissionSlice, onEdit: conv.composerProps.onDraftTextChange,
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

      return (
        <KuloComposer
          {...conv.composerProps}
          onDraftTextChange={sub.onDraftTextChange}
          connected
          canQueueMessages
          allowVoice={false}
          busy={hub.live.busy} onAbort={conv.abort}
          conversationKey="topic:root:1"
          onSubmit={() => void sub.submitMessage()}
        />
      );
    }

    await dom.mount(<Harness />);

    const textarea = () => {
      const el = document.querySelector<HTMLTextAreaElement>("textarea[data-kulo-companion-input]");
      expect(el).toBeTruthy();
      return el!;
    };

    const typeText = async (value: string) => {
      const el = textarea();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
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
      sendWsWithAck,
      discarded,
      textarea,
      typeText,
      pressEnter,
      enqueueImage,
      getShellRenders: () => shellRenders,
      getActionError: () => actionError,
      getConv: () => convApi,
      setLoaded: (loaded: boolean) => act(() => setConversationLoaded(loaded)),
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

  it("pins group mentions to UTF-16 positions and the membership at composition", async () => {
    const h = await mountWorkbench({ member: "original", captureSeenSpeech: () => [11] });
    await h.typeText("  👋 @Kulo 让 ＠Coder 再看看 ");
    await h.pressEnter();
    expect(h.enqueued[0]?.envelope).not.toHaveProperty("seenSpeechIds");
    expect(h.enqueued[0]?.envelope).toMatchObject({
      type: "chat.send", topicId: "team", content: "👋 @Kulo 让 ＠Coder 再看看", expectedWorkspaceRevision: 1,
      workspaceMentions: [{ id: "kulo", name: "Kulo", start: 3, end: 8 }, { id: "original", name: "Coder", start: 11, end: 17 }],
    });
  });

  it("keeps a draft local if a member is deleted and replaced under the same name", async () => {
    const h = await mountWorkbench({ member: "original" });
    await h.typeText("@Coder 检查");
    await h.replaceMember("replacement");
    await h.typeText("@Coder 检查设置");
    await h.pressEnter();
    expect(h.enqueued).toHaveLength(0);
    expect(h.textarea().value).toBe("@Coder 检查设置");
    expect(h.getActionError()).toContain("重新点名");
    await h.typeText("检查设置");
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
    expect(kuloRest.uploadFile).not.toHaveBeenCalled();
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
