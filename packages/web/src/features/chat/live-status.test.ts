import { expect, it } from "vitest";
import type { LiveStreamState as LS, ToolActionMeta as TM } from "@kulo/protocol";
import { LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS as THR, resolveLiveWaitStatus as waitSt, resolveToolActionLabel as toolLbl } from "./live-status";

const [Z, E, KD, KM, MA] = ["zh-CN", "en", "kulo_dispatch", "kulo_memory", "memory_access"] as const;
const SP = { showProcess: true };
const el = (elapsedSeconds: number) => ({ elapsedSeconds });
const live = (x: Partial<LS> = {}): LS => ({ busy: true, activeTools: [], queuedCount: 0, ...x });
const tool = (name: string, meta?: Partial<TM>, x: Partial<LS> = {}) =>
  live({ activeTools: [{ callId: "c1", name, ...(meta ? { actionMeta: { category: "other", labelKey: "", status: "running", ...meta } } : {}) }], ...x });

it.each([
  [live(), Z, el(THR - 1), null, null],
  [live(), Z, el(12), "等待模型响应", "（12s）"],
  [live(), E, el(12), "Waiting for model", " (12s)"],
  [tool(KD, undefined, { retrying: { attempt: 2, at: 1234 }, streamingThinking: "r" }), Z, el(30), "模型响应异常，正在重试（第 2 次）…", null],
  [tool(KD, undefined, { streamingThinking: "r" }), Z, el(30), "正在派发任务…", null],
  [tool(KD), E, SP, "Dispatching task…", null],
  [live({ streamingThinking: "Checking..." }), E, el(20), "Thinking…", null],
  [tool("kulo_lark_bridge", { labelKey: "kulo_lark_bridge" }), Z, { showProcess: false }, "正在访问飞书…", null],
  [tool("web_fetch", { category: "read", labelKey: "web_fetch", targetLabel: "docs.example.com" }), E, SP, "Reading webpage · docs.example.com", null],
  [tool(`mcp_kulo-brain_${KD}`, { category: "write", labelKey: KD }), Z, SP, "正在派发任务…", null],
  [tool(`Run mcp_kulo-brain_${KM}`, { labelKey: MA }), E, SP, "Accessing memory…", null],
  [tool("search_web"), Z, SP, "正在搜索…", null],
] as const)("wait status %#", (state, language, opts, label, elapsedSuffix) => {
  expect(waitSt(state, { language, ...opts })).toEqual({ label, elapsedSuffix });
});

it.each([
  [KM, { labelKey: MA, status: "running" as const }, true, Z, "正在访问记忆"],
  [KM, { labelKey: MA, status: "ok" as const }, false, Z, "访问记忆"],
  [KM, { labelKey: MA, status: "ok" as const }, false, E, "Accessed memory"],
  ["kulo_tasks", undefined, true, E, "Checking task status"],
] as const)("tool label %#", (name, actionMeta, running, language, want) => {
  expect(toolLbl({ name, actionMeta, running, language })).toBe(want);
});
