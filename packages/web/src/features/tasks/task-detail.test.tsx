import "react";
import type { ComponentProps, KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TextArea } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatDisplayItem, TicketRecord } from "@kulo/protocol";
import { findElements, reactHarness, renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { KuloTaskProjection, taskPreviewDocument, TaskStatus } from "../../kulo-tasks";
import { TaskTimeline, taskTimeline, toolActionSummary } from "./task-timeline";

const mode = vi.hoisted(() => ({ hooks: false }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  const mocked = mockReactModule(actual);
  const wrap = <K extends keyof typeof actual>(k: K) =>
    (...args: unknown[]) =>
      (mode.hooks ? (mocked[k] as (...a: unknown[]) => unknown)(...args) : (actual[k] as (...a: unknown[]) => unknown)(...args));
  return { ...actual, useState: wrap("useState"), useRef: wrap("useRef"),
    useEffect: wrap("useEffect"),
    useCallback: wrap("useCallback"), useMemo: wrap("useMemo"), useSyncExternalStore: wrap("useSyncExternalStore") };
});

vi.mock("./quota-resume-popover", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./quota-resume-popover")>()),
  useTaskClock: () => 10_000,
}));

const ticket: TicketRecord = {
  id: "failed-task", commandId: "test-command", title: "识别用户语音消息", goal: "转写语音", scope: "音频文件",
  role: "scout", status: "failed", envId: "local", workspaceDir: "/private/var/folders/very-long-workspace-directory/recordings/task-transcription",
  workerConversationId: 3, runEpoch: 1, createdAt: 1, updatedAt: 2,
  latestReport: { state: "failed", summary: "当前环境没有可用的音频转写工具。", deliverable: "当前环境没有可用的音频转写工具。", at: 2 },
};
const render = (changes: Partial<TicketRecord> = {},
  options: Partial<ComponentProps<typeof KuloTaskProjection>> = {}) =>
  renderToStaticMarkup(<KuloTaskProjection detail={{ ticket: { ...ticket, ...changes },
    transcript: [],
    live: { busy: false, activeTools: [], queuedCount: 0 } }} roleLabel="临时工" onRetry={async () => {}} onArchiveClose={async () =>
        {}} onStop={() =>
        {}} onDefer={() => {}} onAnswerBlocker={async () => {}} {...options} />);
const btn = (html: string, label: string) =>
  (html.match(/<button\b[\s\S]*?<\/button>/g) ?? []).find((m) => m.includes(`aria-label="${label}"`) || m.includes(`>${label}</button>`)) ?? "";

beforeEach(() => {
  mode.hooks = false;
  resetReactHarness();
});
afterEach(() => {
  mode.hooks = false;
  resetReactHarness();
});

describe("task detail projection", () => {
  it("links directory-bound tasks only to the original conversation and keeps the exact target visible", () => {
    const html = render({ status: "waiting", originTopicId: "item", projectId: "internal-id",
      waiting: { reason: "project", since: 1 } }, { onOpenOrigin: vi.fn(), deviceName: "工作站" });
    expect(html).toContain("原会话");
    expect(html).toContain("等待目录可用");
    expect(html).toContain("工作站");
    expect(html).toContain(ticket.workspaceDir);
    expect(html).not.toMatch(/项目|internal-id/);
    expect(render({ projectId: "internal-id" })).not.toContain("原会话");
  });

  it("prioritizes completed results, compacts paths, and surfaces failure/recovery once", () => {
    const ready = render({ status: "ready", latestReport: { state: "ready", summary: "页面已保存", deliverable: "已生成 index.html", at: 2 } });
    expect(ready).toContain("交付结果");
    expect(ready).toContain("已生成 index.html");
    expect(ready).not.toContain('role="progressbar"');
    expect(ready.indexOf("已生成 index.html")).toBeLessThan(ready.indexOf("任务信息"));

    const summaryOnly = render({ status: "ready", latestReport: { state: "ready", summary: "任务处理完成", at: 2 } });
    expect(summaryOnly.split("任务处理完成")).toHaveLength(2);

    const scratchDir = "/private/very-long/scratch/task";
    const compacted = render({ status: "ready", scratchDir,
      latestReport: { state: "ready", summary: `已在 ${ticket.workspaceDir} 保存页面`, deliverable: `草稿位于 ${scratchDir}/index.html`, at: 2 } });
    const result = compacted.match(/<article class="kulo-task-result-content">([\s\S]*?)<\/article>/)?.[1];
    expect(result).toContain("工作目录");
    expect(result).not.toContain(ticket.workspaceDir);
    expect(result).not.toContain(scratchDir);
    expect(compacted).toContain(`${scratchDir}/index.html`);

    const failed = render();
    expect(failed.split(ticket.latestReport!.summary)).toHaveLength(2);
    expect(failed).toContain(`aria-label="重试任务：${ticket.title}"`);
    expect(failed).toContain(`aria-label="忽略任务：${ticket.title}"`);

    const recovery = { state: "recovering" as const, attempts: 1, startedAt: 1, deadlineAt: 600_001 };
    expect(render({ recovery })).toContain('aria-label="正在恢复任务"');
    expect(renderToStaticMarkup(<TaskStatus status="failed" recovery={recovery} />)).toContain("恢复中");
    expect(renderToStaticMarkup(<TaskStatus status="failed" recovery={{ ...recovery, state: "exhausted" }} />)).toContain("需处理");
  });

  it("handles offline durable actions, pending answers, quick-action blockers, coordinator waits, and stopped states",
    () => {
    const offline = render({ status: "blocked" },
      { connected: false, canQueueActions: true, detailError: "连接中断", onRetryInspect: () => {} });
    expect(btn(offline, `停止任务：${ticket.title}`)).not.toMatch(/\sdisabled(?:=|\s|>)/);
    expect(btn(offline, "重试加载")).toMatch(/\sdisabled(?:=|\s|>)/);

    for (const status of ["failed", "blocked", "ready"] as const) {
      const noOutbox = render({ status }, { connected: true, canQueueActions: false });
      const labels = status === "failed" ? [`重试任务：${ticket.title}`, `忽略任务：${ticket.title}`] : status === "blocked" ? [`停止任务：${ticket.title}`, `重试任务：${ticket.title}`] : [`关闭任务：${ticket.title}`];
      for (const l of labels) expect(btn(noOutbox, l)).toMatch(/\sdisabled(?:=|\s|>)/);
    }

    const pendingAns = render({ status: "blocked" },
      { connected: false, canQueueActions: true, pendingAnswer: { text: "保留原端口 8080", commandId: "ans:1" } });
    expect(pendingAns).toContain("保留原端口 8080</textarea>");
    expect(pendingAns.match(/<textarea\b[^>]*>/)?.[0]).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(pendingAns).toContain('data-pending="true"');

    const quick = render({
      status: "waiting", latestReport: { state: "blocked", summary: "Port", question: "Old?", at: 2 },
      waiting: { reason: "user", since: 2, detail: "8888 端口冲突？",
        options: [{ id: "reuse", label: "复用 8888", tone: "primary" }, { id: "stop", label: "结束", tone: "secondary", action: "stop" }] },
    }, { pendingStop: true });
    expect(quick).toContain("8888 端口冲突？");
    expect(quick).not.toContain("Old?");
    expect(btn(quick, "复用 8888")).toMatch(/\sdisabled(?:=|\s|>)/);

    const coord = render({ status: "waiting", waiting: { reason: "coordinator", since: 2, detail: "Internal" } });
    expect(coord).toContain("主脑研判中");
    expect(coord).not.toContain("<textarea");

    expect(render({ status: "stopped", stoppedReason: "Stopped by user" })).toContain("已由用户停止");
    expect(render({ status: "stopped", cleanupPending: true, stoppedReason: "用户跳过" })).toContain("清理待确认");
  });

  it("renders external telemetry and resolved human deviceName with envId fallback", () => {
    const withWin = render({ status: "running",
      externalExecution: { binding: { kind: "antigravity", envId: "local" },
        contextUsage: { usedTokens: 0, contextWindow: 200_000, percent: 0, updatedAt: 10 }, activeSessionMode: "plan" } });
    expect(withWin).toContain("上下文 0 / 200k (0%)");
    expect(withWin).toContain("模式 plan");
    expect(render({ status: "running",
      externalExecution: { binding: { kind: "antigravity", envId: "local" }, contextUsage: { usedTokens: 42_500, updatedAt: 10 } } })).toContain("上下文 42.5k");
    expect(render({ status: "running", externalExecution: { binding: { kind: "antigravity", envId: "local" } } })).not.toContain("上下文 ");

    const humanized = render({ envId: "env-macmini-01" }, { deviceName: "书房 Mac mini" });
    expect(humanized).toContain("<dt>设备</dt><dd>书房 Mac mini</dd>");
    expect(render({ envId: "env-macmini-01" }, { deviceName: "   " })).toContain("<dt>设备</dt><dd>env-macmini-01</dd>");
  });

  it("submits blocker answer on Cmd/Ctrl+Enter while ignoring plain Enter and IME composition",
    async () => {
    mode.hooks = true;
    const blocked: TicketRecord = { ...ticket, id: "blocked-task", status: "blocked",
      waiting: { reason: "user", since: 2, detail: "复用端口？" } };
    const mkKey = (ov: Partial<KeyboardEvent<HTMLTextAreaElement>> & { isComposing?: boolean } = {}) => {
      const { isComposing = false, ...rest } = ov;
      return { key: "Enter", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
        keyCode: 13,
        nativeEvent: { isComposing }, preventDefault: vi.fn(), ...rest } as unknown as KeyboardEvent<HTMLTextAreaElement>;
    };
    const renderBlocker = (onAnswerBlocker = vi.fn(async () => {})) => {
      const tree = renderWithHooks(() => KuloTaskProjection({
        detail: { ticket: blocked, transcript: [],
          live: { busy: false, activeTools: [], queuedCount: 0 } },
        roleLabel: "开发者", deviceName: "书房 Mac mini", onAnswerBlocker,
        onStop: vi.fn(), onRetry: vi.fn(async () => {}), onArchiveClose: vi.fn(async () =>
          {}), onDefer: vi.fn(),
      }));
      return { area: findElements<ComponentProps<typeof TextArea>>(tree, TextArea)[0]!,
        onAnswerBlocker };
    };
    const onCmd = vi.fn(async () => {});
    renderBlocker(onCmd).area.props.onChange?.({ target: { value: "继续使用 8888" } } as never);
    const typed = renderBlocker(onCmd);
    const plain = mkKey();
    typed.area.props.onKeyDown?.(plain);
    expect(plain.preventDefault).not.toHaveBeenCalled();
    typed.area.props.onKeyDown?.(mkKey({ metaKey: true, isComposing: true }));
    typed.area.props.onKeyDown?.(mkKey({ ctrlKey: true, keyCode: 229 }));
    typed.area.props.onCompositionStart?.({} as never);
    typed.area.props.onKeyDown?.(mkKey({ metaKey: true }));
    typed.area.props.onCompositionEnd?.({} as never);
    expect(onCmd).not.toHaveBeenCalled();

    const cmdEv = mkKey({ metaKey: true });
    typed.area.props.onKeyDown?.(cmdEv);
    await Promise.resolve();
    expect(cmdEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCmd).toHaveBeenCalledWith("blocked-task", "继续使用 8888", expect.any(String), undefined);

    reactHarness.reset();
    const onCtrl = vi.fn(async () => {});
    renderBlocker(onCtrl).area.props.onChange?.({ target: { value: "换用 8889" } } as never);
    const ctrlEv = mkKey({ ctrlKey: true });
    renderBlocker(onCtrl).area.props.onKeyDown?.(ctrlEv);
    await Promise.resolve();
    expect(ctrlEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCtrl).toHaveBeenCalledWith("blocked-task", "换用 8889", expect.any(String), undefined);
  });

  it("groups timeline tool calls, summarizes args, and isolates HTML preview via CSP", () => {
    const call = (id: string, name = "bash") =>
      ({ id, name, argsSummary: '{"command":"wc -c index.html"}' });
    const msg = (id: number, ov: Partial<ChatDisplayItem> = {}): ChatDisplayItem =>
      ({ id, role: "assistant", text: "", ...ov });
    const entries = taskTimeline([msg(1, { toolCalls: [call("a"), call("b")] }),
      msg(2, { toolCalls: [call("c")] }),
      msg(3, { text: "保存" }), msg(4, { toolCalls: [call("d")] })]);
    expect(entries.map((e) => e.kind)).toEqual(["tools", "message", "tools"]);
    expect(taskTimeline([msg(1), msg(2, { thinking: "检查" }),
      msg(3, { parts: [{ partId: "f", type: "file", assetId: "att_1" }] })])).toHaveLength(2);
    expect(toolActionSummary(call("a"))).toBe("wc -c index.html");
    expect(toolActionSummary({ ...call("a"),
      argsSummary: '{"command":"trunc...' })).toBe('{"command":"trunc...');

    const html = renderToStaticMarkup(<TaskTimeline ticketId="t1" roleLabel="开发者" live={{ busy: false,
      activeTools: [], queuedCount: 0 }} transcript={[msg(1,
        { role: "user", text: "生成页面", createdAt: 1 }),
        msg(2, { toolCalls: [{ ...call("f"), result: { text: "读取失败", isError: true } }] })]} />);
    expect(html).toContain("任务执行时间线");
    expect(html).toContain("读取失败");
    expect(html).toContain('data-error="true"');

    const doc = taskPreviewDocument("<html><button>测试</button></html>");
    expect(doc.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(doc).toContain("connect-src 'none'");
    expect(doc).toContain("script-src 'unsafe-inline'");
  });
});
