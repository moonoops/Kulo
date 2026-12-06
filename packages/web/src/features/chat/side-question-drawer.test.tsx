import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  SIDE_QUESTION_MAX_USER_TURNS as MAX, formatSideQuestionInsertDraft as fmtDraft,
  type ChatDisplayItem as CDI, type SideQuestionView as SQV,
} from "@kulo/protocol";
import { makeTopic } from "../../../test/helpers/fixtures";
import { MessageActions as MA } from "./message-actions";
import { SideQuestionDrawer as SQD } from "./side-question-drawer";
import { useChatSubmission as useSub, type UseChatSubmissionParams as SubP } from "./use-chat-submission";
import { isSideQuestionAwaitingReply as awaiting } from "../shell/use-conversation-state";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (f: string) => fs.readFileSync(path.join(here, f), "utf8");
const idle = { busy: false, activeTools: [], queuedCount: 0 };
const noop = () => {};
const n = (...fs: Array<{ mock: { calls: unknown[] } }>) => fs.map((f) => f.mock.calls.length);
const has = (h: string, ys: string[], ns: string[] = []) => [ys.forEach((s) => expect(h).toContain(s)), ns.forEach((s) => expect(h).not.toContain(s))];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const view = (over: Partial<SQV> = {}): SQV => ({
  record: {
    id: "sq1", parentTopicId: "root", parentConversationId: 1, conversationId: 42, forkedAtEntryId: 10,
    title: "索引", quoteSnippet: "复合索引", status: "active", userTurnCount: 1, maxUserTurns: MAX, createdAt: 1, updatedAt: 2, expiresAt: 3,
  },
  messages: [{ id: 101, role: "user", text: "q" }, { id: 102, role: "assistant", text: "a" }],
  live: idle, remainingTurns: MAX - 1, limitReached: false, ...over,
});

async function runSub(currentDraft: string, over: Partial<SubP> = {}) {
  let drafts: Record<string, string> = { root: currentDraft };
  const enq = vi.fn(async (envelope) => ({ id: "o1", sequence: 1, scope: "s1", envelope, state: "queued", createdAt: 1, attempt: 0, nextAttemptAt: 0 }));
  const [send, setErr, onSq] = [vi.fn(async () => ({ ok: true })), vi.fn(), vi.fn(async () => true)];
  const params = {
    connected: true, outboxReady: true, deliveryScope: "s1", activeTopicId: "root",
    topicDrafts: { isLocal: () => false, ensure: async () => makeTopic({ id: "root" }) },
    currentDraftKey: "root", currentDraft, currentAttachments: [],
    draftEditRevisionRef: { current: 1 }, editingSubmissionRef: { current: new Map() },
    selectedTargetDeviceId: "", persistedTargetDeviceId: "", topicTargetOverrides: {},
    viewingHistory: false, nearBottomRef: { current: true }, setShowToBottom: noop, setReplyDrafts: noop,
    setComposerDrafts: (u: unknown) => { drafts = typeof u === "function" ? u(drafts) : u; },
    removeAttachment: noop, setActionError: setErr, clearError: noop, enqueueWs: enq,
    waitForQueuedAck: async () => ({}), sendWsWithAck: send, onSideQuestionSubmit: onSq, ...over,
  } as unknown as SubP;
  let api!: ReturnType<typeof useSub>;
  const H = () => {
    api = useSub(params);
    return null;
  };
  ssr(<H />);
  await api.submitMessage();
  return { drafts, enq, send, setErr, onSq };
}

it("/btw intercepts, blocks attachments, routes text", async () => {
  const h = await runSub("/btw 错误码？");
  expect([h.onSq.mock.calls, ...n(h.enq, h.send), h.drafts.root]).toEqual([[["错误码？"]], 0, 0, ""]);
  const att = { id: "a1", name: "a.txt", mimeType: "text/plain", size: 12, kind: "file" as const, url: "/api/uploads/a1" };
  const blk = await runSub("/btw 附件", { currentAttachments: [{ localId: "a1", status: "ready", ...att, attachment: att }] });
  expect([...n(blk.onSq, blk.enq), blk.setErr.mock.calls.at(-1)?.[0]]).toEqual([0, 0, expect.stringContaining("附件")]);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  for (const d of ["主对话", "/btwfoo 非指令"]) {
    const m = await runSub(d);
    expect(n(m.onSq, m.enq)).toEqual([0, 1]);
  }
});

it("draft format, awaiting state, Drawer invariants", () => {
  expect(fmtDraft("结论。", "想法")).toBe("想法\n\n> 结论。\n\n");
  const uMsg = (text: string) => [{ id: 101, role: "user" as const, text }];
  const cases: Array<[SQV | null, boolean]> = [
    [null, false], [view(), false], [view({ live: { ...idle, busy: true } }), true],
    [view({ messages: uMsg("w") }), true], [view({ messages: uMsg("f"), live: { ...idle, runFailure: { reason: "err" } } }), false],
  ];
  for (const [v, w] of cases) expect(awaiting(v)).toBe(w);
  const drawer = ssr(
    <SQD open sideQuestion={view()} loading={false} submitting={false} error={null} connected onSend={async () => true} onInsertToMainComposer={noop} onClose={noop} />,
  );
  expect(typeof drawer).toBe("string");
  const src = read("side-question-drawer.tsx");
  const cTag = src.match(/<Drawer\.Content\b[^>]*>/)?.[0] ?? "";
  expect([cTag.includes('placement="right"'), /\bmax-w-|\bw-\[/.test(cTag)]).toEqual([true, false]);
  has(src.match(/<Drawer\.Dialog\b[^>]*>/)?.[0] ?? "", ["w-full", "max-w-[440px]"]);
  has(src, ["Drawer.Dialog", "支线 · 不写入主对话", "插入主框", "kulo-context-field", 'variant="secondary"', "scrollbar"], ["<Tabs", "promote"]);
  const item: CDI = { id: 25, role: "assistant", text: "追问" };
  has(ssr(<MA item={item} onReply={noop} onSideQuestion={noop}><p>追问</p></MA>), ["追问", 'aria-label="复制消息"', 'aria-label="回复消息"']);
  expect(read("message-actions.tsx")).toContain("支线追问");
});
