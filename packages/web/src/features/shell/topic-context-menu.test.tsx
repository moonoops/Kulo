import type { ComponentProps as CP } from "react";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { makeTopic } from "../../../test/helpers/fixtures";
import { setLanguage as setLang } from "../../kulo-i18n";
import { ArchivedTopicBar as ArchBar } from "./workbench-titlebar";
import { evaluateTopicConversationFrame as evalFrame } from "./root-rotation";
import { TopicContextMenu as Menu, formatContextTokens as fmt } from "./topic-context-menu";
import { WorkbenchTitlebar as Bar } from "./workbench-titlebar";

const noop = () => {};
const al = (s: string) => `aria-label="${s}"`;
const ctx = { tokens: 38_000, source: "usage" as const, window: 256_000, softLimit: 72_000, warnLimit: 108_000 };
const c128 = { window: 128_000, softLimit: 72_000, warnLimit: 97_200 };
const top = (id: string, conversationId: number, master = false) => makeTopic({ id, conversationId, master });
const has = (h: string, ys: string[], ns: string[] = []) => [ys.forEach((s) => expect(h).toContain(s)), ns.forEach((s) => expect(h).not.toContain(s))];
type BarP = CP<typeof Bar>;
const bar = (over: Partial<BarP> = {}) => ssr(
  <Bar
    {...({
      settingsMode: false, settingsModule: "models", language: "zh-CN", projectedTitle: "",
      activeTopicId: "root", activeTopicTitle: "主对话", activeTopic: top("root", 1, true),
      locatingMessage: false, envs: [], selectedTargetDeviceId: "", connected: true,
      liveBusy: false, liveContext: ctx, filesRevision: "1:1", isLocalTopic: false,
      activeTopicTaskCount: 0, rightExpanded: false, previewSessions: [],
      onCloseProjection: noop, onSelectTargetDevice: noop, onOpenConversationSearch: noop,
      onNavigateConversation: noop, onPatchTopic: noop, onToggleRightPanel: noop, onOpenPreviewModal: noop,
      ...over,
    } as BarP)}
  />,
);
const env = (id: string, name: string, kind: "local" | "reverse-ws") => ({
  id, name, kind, online: true, platform: "darwin", arch: "arm64", rootDir: "/w",
  capabilities: ["fs", "bash"], connectedAt: 1, lastSeenAt: 1,
});
const menu = (over: Partial<CP<typeof Menu>>) => ssr(<Menu topicId="root" isLocalTopic={false} connected liveBusy={false} {...over} />);
afterEach(() => setLang("zh-CN"));

it("formats tokens, renders root/unknown/error, hides drafts", () => {
  for (const [n, w] of [[undefined, ""], [650, "650"], [12_400, "12.4k"], [72_000, "72k"], [128_400, "128k"], [1_000_000, "1M"]] as const) expect(fmt(n)).toBe(w);
  has(bar(), ["上下文 约 38k · 整理阈值 72k"], ["话题操作"]);
  has(bar({ activeTopicId: "local:draft-1", isLocalTopic: true }), [], ["整理阈值"]);
  has(menu({ context: c128 }), ["上下文 未知 · 整理阈值 72k"]);
  has(menu({ context: { ...c128, tokens: 100_000, source: "usage", compactionError: "超时" } }), ["上下文整理异常", "text-danger"]);
});

it("marks titlebar buttons as kulo-window-control", () => {
  const shared: Partial<BarP> = {
    activeTopicId: "t1", activeTopicTitle: "排查", activeTopicTaskCount: 2, activeTopic: top("t1", 2),
    envs: [env("local", "Macmini.local", "local"), env("mb", "MacBook", "reverse-ws")],
    liveContext: { ...ctx, tokens: 12_000 },
    previewSessions: [{ id: "p1", ticketId: "T-1", envId: "local", deviceName: "Macmini.local", title: "浏览", tool: "browser" }],
  };
  for (const [o, n] of [[shared, 7], [{ ...shared, projectedTicketId: "T-1", projectedTitle: "详情" }, 2]] as const) {
    const h = bar(o);
    const bs = h.match(/<button\b[^>]*>/g) ?? [];
    expect(bs).toHaveLength(n);
    if (n === 7) expect(h).toContain(al("执行设备"));
    for (const b of bs) expect(b).toMatch(/\bkulo-window-control\b/);
  }
});

it("ArchivedTopicBar, frame eval, ACP topics", () => {
  const at = "主对话归档 · 2026-11-23";
  has(ssr(<ArchBar topicTitle={at} connected onRestore={noop} />), ["此会话已归档，当前为只读", al(`还原“${at}”`), "还原会话"]);
  const base = { frameTopicId: "root", activeTopicId: "root", selectionVersion: 1, versionedSelections: true, changingTopic: false };
  const frames: Array<[number, number, ReturnType<typeof evalFrame>]> = [
    [1, 5, { accept: false }], [5, 1, { accept: true, rotatedTo: 5 }], [5, 5, { accept: true }],
  ];
  for (const [f, a, w] of frames) expect(evalFrame({ ...base, frameConversationId: f, activeConversationId: a })).toEqual(w);
  const empty = { window: 0, softLimit: 0, warnLimit: 0 };
  const mb = { conversationId: 3, isMasterTopic: true, isMainBrain: true };
  expect(menu({ topicId: "acp", isMasterTopic: false, isMainBrain: true, context: empty })).toBe("");
  has(menu({ ...mb, context: empty }), [al("归档并开始新对话")], ["未知", "整理阈值"]);
  setLang("en");
  has(menu({ ...mb, context: undefined }), [al("Archive and start new conversation")], ["Unknown"]);
  setLang("zh-CN");
  has(bar({ activeTopicId: "acp", activeTopicTitle: "ACP", liveContext: undefined, isMainBrain: true, activeTopic: top("acp", 2) }), [], ["上下文", "归档并开始新对话"]);
});
