import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTopic, noop } from "../../../test/helpers/fixtures";
import { setLanguage } from "../../kulo-i18n";
import { evaluateTopicConversationFrame } from "./root-rotation";
import { formatContextTokens, TopicContextMenu } from "./topic-context-menu";
import { WorkbenchShell, type WindowSizeClass, type WorkbenchRailResizeConfig } from "./workbench-shell";
import { ArchivedTopicBar, WorkbenchTitlebar } from "./workbench-titlebar";

afterEach(() => {
  setLanguage("zh-CN");
  vi.unstubAllGlobals();
});

const al = (s: string) => `aria-label="${s}"`;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const has = (h: string, ys: string[], ns: string[] = []) => {
  ys.forEach((s) => expect(h).toContain(s));
  ns.forEach((s) => expect(h).not.toContain(s));
};

describe("TopicContextMenu & WorkbenchTitlebar", () => {
  const ctx = { tokens: 38_000, source: "usage" as const, window: 256_000, softLimit: 72_000, warnLimit: 108_000 };
  const c128 = { window: 128_000, softLimit: 72_000, warnLimit: 97_200 };
  const top = (id: string, conversationId: number, master = false) => makeTopic({ id, conversationId, master });
  type BarP = ComponentProps<typeof WorkbenchTitlebar>;
  const bar = (over: Partial<BarP> = {}) => ssr(
      <WorkbenchTitlebar
        {...({
          settingsMode: false, settingsModule: "models", language: "zh-CN", projectedTitle: "",
          activeTopicId: "root", activeTopicTitle: "主对话", activeTopic: top("root", 1, true),
          locatingMessage: false, envs: [], selectedTargetDeviceId: "", connected: true,
          liveBusy: false, liveContext: ctx, filesRevision: "1:1", isLocalTopic: false,
          filesOpen: false,
          onCloseProjection: noop, onSelectTargetDevice: noop, onOpenConversationSearch: noop,
          onNavigateConversation: noop, onPatchTopic: noop, onOpenConversationFiles: noop,
          ...over,
        } as BarP)}
      />,
    );
  const env = (id: string, name: string, kind: "local" | "reverse-ws") => ({
    id, name, kind, online: true, platform: "darwin", arch: "arm64", rootDir: "/w",
    capabilities: ["fs", "bash"], connectedAt: 1, lastSeenAt: 1,
  });
  const menu = (over: Partial<ComponentProps<typeof TopicContextMenu>>) =>
    ssr(<TopicContextMenu topicId="root" isLocalTopic={false} connected liveBusy={false} {...over} />);

  it("formats tokens, renders root/unknown/error, hides drafts", () => {
    const tokens = [[undefined, ""], [650, "650"], [12_400, "12.4k"], [72_000, "72k"], [128_400, "128k"], [1_000_000, "1M"]] as const;
    for (const [n, w] of tokens) expect(formatContextTokens(n)).toBe(w);
    has(bar(), ["上下文 约 38k · 整理阈值 72k"], ["话题操作"]);
    has(bar({ activeTopicId: "local:draft-1", isLocalTopic: true }), [], ["整理阈值"]);
    has(menu({ context: c128 }), ["上下文 未知 · 整理阈值 72k"]);
    has(menu({ context: { ...c128, tokens: 100_000, source: "usage", compactionError: "超时" } }), ["上下文整理异常", "text-danger"]);
  });

  it("keeps history and file entry points with their own expanded state", () => {
    has(bar({ filesOpen: true }), [al("对话文件"), al("搜索聊天记录")], ["任务栏", "提醒与任务", "待查看"]);
    has(bar({ settingsMode: true }), [], [al("对话文件"), al("搜索聊天记录")]);
  });

  it("marks titlebar buttons as kulo-window-control", () => {
    const shared: Partial<BarP> = {
      activeTopicId: "t1", activeTopicTitle: "排查", activeTopic: top("t1", 2),
      envs: [env("local", "Macmini.local", "local"), env("mb", "MacBook", "reverse-ws")],
      liveContext: { ...ctx, tokens: 12_000 },
    };
    for (const [o, n] of [[shared, 5], [{ ...shared, projectedTicketId: "T-1", projectedTitle: "详情" }, 1]] as const) {
      const h = bar(o);
      const bs = h.match(/<button\b[^>]*>/g) ?? [];
      expect(bs).toHaveLength(n);
      if (n === 5) has(h, [al("执行设备"), al("搜索聊天记录"), al("对话文件")], [al("搜索对话正文")]);
      for (const b of bs) expect(b).toMatch(/\bkulo-window-control\b/);
    }
  });

  it("ArchivedTopicBar, frame eval, ACP topics", () => {
    const at = "主对话归档 · 2026-11-23";
    has(ssr(<ArchivedTopicBar topicTitle={at} connected onRestore={noop} />), ["此会话已归档，当前为只读", al(`还原“${at}”`), "还原会话"]);
    const base = { frameTopicId: "root", activeTopicId: "root", selectionVersion: 1, versionedSelections: true, changingTopic: false };
    const frames: Array<[number, number, ReturnType<typeof evaluateTopicConversationFrame>]> = [
      [1, 5, { accept: false }], [5, 1, { accept: true, rotatedTo: 5 }], [5, 5, { accept: true }],
    ];
    for (const [f, a, w] of frames) eq(evaluateTopicConversationFrame({ ...base, frameConversationId: f, activeConversationId: a }), w);
    const empty = { window: 0, softLimit: 0, warnLimit: 0 };
    const mb = { conversationId: 3, isMasterTopic: true, isMainBrain: true };
    eq(menu({ topicId: "acp", isMasterTopic: false, isMainBrain: true, context: empty }), "");
    has(menu({ ...mb, context: empty }), [al("归档并开始新对话")], ["未知", "整理阈值"]);
    setLanguage("en");
    has(menu({ ...mb, context: undefined }), [al("Archive and start new conversation")], ["Unknown"]);
    setLanguage("zh-CN");
    has(bar({ activeTopicId: "acp", activeTopicTitle: "ACP", liveContext: undefined, isMainBrain: true,
      activeTopic: top("acp", 2) }), [], ["上下文", "归档并开始新对话"]);
  });
});

describe("WorkbenchShell", () => {
  type X = { settingsMode?: boolean; rightResize?: WorkbenchRailResizeConfig; rightHeaderActions?: ReactNode };
  const [W, EX, AH, IN, DC] = ["--kulo-rail-custom-width", "expanded", 'aria-hidden="true"', 'inert=""', 'data-collapsed="true"'] as const;
  const rsz = (width: number, label?: string): X => ({ settingsMode: true, rightResize: { width, onWidthChange: noop, label } });
  const sepOf = (h: string, side = "end") =>
    h.match(/<div\b[^>]*role="separator"[^>]*>/g)?.find(tag => tag.includes(`data-side="${side}"`)) ?? "";
  const asides = (h: string) => h.match(/<aside\b[^>]*>/g) ?? [];
  const sh = (sizeClass: WindowSizeClass, left = false, right = left, x?: X) =>
    ssr(
      <WorkbenchShell
        sizeClass={sizeClass} leftCollapsed={left} rightCollapsed={right} sheet={undefined} onCloseSheet={noop}
        leftLabel="导航" rightLabel="任务" leftControl={<button aria-label="切换导航" />} titlebarContent={<h1>话题</h1>}
        rightControl={<button aria-label="切换任务栏" />} leftContent={<p>话题列表</p>} centerContent={<p>对话</p>}
        rightContent={<p>任务列表</p>} {...x}
      />,
    );
  const ex = (x?: X, r = false) => sh(EX, false, r, x);

  it.each([[EX, 2, true, true], ["medium", 1, true, false], ["compact", 0, false, false]] as const)("handles %s panes", (sc, n, l, r) => {
    const col = sh(sc, true);
    has(col, [al("切换导航"), al("切换任务栏"), "话题", "对话"]);
    const ps = asides(col);
    expect(ps).toHaveLength(n);
    for (const p of ps) has(p, [DC, AH, IN]);
    eq([col.includes("话题列表"), col.includes("任务列表")], [sc !== "compact", sc === EX]);
    const open = sh(sc);
    has(open, [`data-left-visible="${l}"`, `data-right-visible="${r}"`]);
    eq([open.includes("话题列表"), open.includes("任务列表")], [l, r]);
  });

  it("collapsed a11y and macOS Electron titlebar", () => {
    for (const [l, r] of [[true, false], [false, true]] as const) {
      const h = sh(EX, l, r);
      const ps = asides(h);
      expect(ps).toHaveLength(2);
      for (const [i, c] of [l, r].entries()) eq([ps[i]!.includes(AH), ps[i]!.includes(IN)], [c, c]);
      has(h, ["话题列表", "任务列表"]);
    }
    const uas: Array<[string, boolean]> = [
      ["(Macintosh; Intel Mac OS X) Electron/45.3.3", true],
      ["(Macintosh; Intel Mac OS X) Chrome/142.0", false],
      ["(Windows NT 10.0) Electron/45.3.3", false],
    ];
    for (const [ua, nat] of uas) {
      vi.stubGlobal("navigator", { userAgent: `Mozilla/5.0 ${ua}` });
      const h = ex();
      eq([h.includes('data-native-titlebar="true"'), h.match(/<header\b/g)?.length,
        h.includes('class="kulo-window-titlebar" aria-hidden')], [nat, 1, false]);
    }
  });

  it("links the width handle to the inline sidebar and omits it from drawers", () => {
    for (const layout of ["expanded", "medium"] as const) {
      const h = sh(layout);
      const sep = sepOf(h, "start");
      has(sep, [al("调整侧栏宽度"), 'aria-orientation="vertical"', 'aria-valuenow="248"', 'tabindex="0"']);
      const id = sep.match(/aria-controls="([^"]+)"/)?.[1];
      expect(asides(h)[0]).toContain(`id="${id}"`);
      has(sepOf(sh(layout, true), "start"), [AH, IN, 'tabindex="-1"', DC]);
    }
    has(sh("compact"), [], ['role="separator"']);
  });

  it("clamped separator, rail actions, drag CSS", () => {
    const h = ex(rsz(640, "调整宽度"));
    const sep = sepOf(h);
    has(sep, ['aria-orientation="vertical"', al("调整宽度"), 'aria-valuemin="320"', 'aria-valuemax="792"',
      'aria-valuenow="640"', 'tabindex="0"', 'data-collapsed="false"']);
    const id = sep.match(/aria-controls="([^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    has(h, [`<aside id="${id}"`, `${W}:640px`]);
    has(ex(rsz(900)), [`${W}:792px`, 'aria-valuenow="792"']);
    has(sepOf(ex(rsz(520), true)), [AH, IN, 'tabindex="-1"', DC]);
    for (const s of [sh("medium", false, false, rsz(520)), ex()]) has(s, [], ['data-side="end"', W]);
    const act: X = { rightHeaderActions: <button type="button" className="kulo-window-control" aria-label="全删任务" /> };
    const slot = ex(act).match(/<div class="kulo-window-rail-control">([\s\S]*?)<\/div>/)?.[1] ?? "";
    has(slot, [al("全删任务"), al("切换任务栏")]);
    expect(slot.indexOf("全删任务")).toBeLessThan(slot.indexOf("切换任务栏"));
    for (const s of [ex(act, true), sh("medium", false, false, act)]) has(s, [], [al("全删任务")]);
    const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../kulo.css"), "utf8");
    expect(css).toMatch(/\.kulo-workbench\[data-native-titlebar="true"\]\s+\.kulo-window-titlebar\s*\{[^}]*-webkit-app-region:\s*drag;/);
    const [, sel = "", body = ""] = css.match(/([^{}]*\.kulo-window-control[^{}]*)\{([^}]*)\}/) ?? [];
    expect(body).toMatch(/-webkit-app-region:\s*no-drag;/);
    has(sel, [
      '.kulo-workbench[data-native-titlebar="true"] .kulo-window-titlebar :is(',
      ...["modal", "drawer", "alert-dialog"].map((x) => `.${x}__backdrop`),
      ...["dropdown", "select", "combo-box"].map((x) => `.${x}__popover`), ".popover", ".toast",
    ]);
  });
});
