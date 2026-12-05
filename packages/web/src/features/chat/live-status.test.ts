import { describe, expect, it } from "vitest";
import type { LiveStreamState } from "@kulo/protocol";
import {
  LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS,
  resolveLiveWaitStatus,
  resolveToolActionLabel,
} from "./live-status";

function baseLive(overrides: Partial<LiveStreamState> = {}): LiveStreamState {
  return {
    busy: true,
    activeTools: [],
    queuedCount: 0,
    ...overrides,
  };
}

describe("resolveLiveWaitStatus", () => {
  it("stays silent below the elapsed threshold when no stage details have arrived", () => {
    expect(resolveLiveWaitStatus(baseLive(), { elapsedSeconds: LIVE_WAIT_ELAPSED_THRESHOLD_SECONDS - 1, language: "zh-CN" }))
      .toEqual({ label: null, elapsedSuffix: null });
  });

  it("separates discrete status label from decorative elapsed seconds after threshold", () => {
    expect(resolveLiveWaitStatus(baseLive(), { elapsedSeconds: 12, language: "zh-CN" })).toEqual({
      label: "等待模型响应",
      elapsedSuffix: "（12s）",
    });
    expect(resolveLiveWaitStatus(baseLive(), { elapsedSeconds: 12, language: "en" })).toEqual({
      label: "Waiting for model",
      elapsedSuffix: " (12s)",
    });
  });

  it("prioritizes retry > active tool > thinking > elapsed wait", () => {
    expect(
      resolveLiveWaitStatus(
        baseLive({
          retrying: { attempt: 2, at: 1234 },
          activeTools: [{ callId: "c1", name: "kulo_dispatch" }],
          streamingThinking: "reasoning",
        }),
        { elapsedSeconds: 30, language: "zh-CN" },
      ),
    ).toEqual({
      label: "模型响应异常，正在重试（第 2 次）…",
      elapsedSuffix: null,
    });

    expect(
      resolveLiveWaitStatus(
        baseLive({
          activeTools: [{ callId: "c1", name: "kulo_dispatch" }],
          streamingThinking: "reasoning",
        }),
        { elapsedSeconds: 30, language: "zh-CN" },
      ),
    ).toEqual({
      label: "正在派发任务…",
      elapsedSuffix: null,
    });

    expect(
      resolveLiveWaitStatus(
        baseLive({
          activeTools: [{ callId: "c1", name: "kulo_dispatch" }],
        }),
        { showProcess: true, language: "en" },
      ),
    ).toEqual({
      label: "Dispatching task…",
      elapsedSuffix: null,
    });

    expect(
      resolveLiveWaitStatus(
        baseLive({ streamingThinking: "Checking..." }),
        { elapsedSeconds: 20, language: "en" },
      ),
    ).toEqual({
      label: "Thinking…",
      elapsedSuffix: null,
    });
  });

  it("uses actionMeta labelKey and targetLabel consistently in both languages", () => {
    expect(
      resolveLiveWaitStatus(
        baseLive({
          activeTools: [
            {
              callId: "c-lark",
              name: "kulo_lark_bridge",
              actionMeta: { category: "other", labelKey: "kulo_lark_bridge", status: "running" },
            },
          ],
        }),
        { showProcess: false, language: "zh-CN" },
      ),
    ).toEqual({
      label: "正在访问飞书…",
      elapsedSuffix: null,
    });

    expect(
      resolveLiveWaitStatus(
        baseLive({
          activeTools: [
            {
              callId: "c-fetch",
              name: "web_fetch",
              actionMeta: {
                category: "read",
                labelKey: "web_fetch",
                targetLabel: "docs.example.com",
                status: "running",
              },
            },
          ],
        }),
        { showProcess: true, language: "en" },
      ),
    ).toEqual({
      label: "Reading webpage · docs.example.com",
      elapsedSuffix: null,
    });
  });

  it("never leaks raw internal kulo_*, mcp_*, or search_web identifiers when targetLabel is absent and humanizes memory_access", () => {
    expect(
      resolveLiveWaitStatus(
        baseLive({
          activeTools: [
            {
              callId: "c-mcp-dispatch",
              name: "mcp_kulo-brain_kulo_dispatch",
              actionMeta: { category: "write", labelKey: "kulo_dispatch", status: "running" },
            },
          ],
        }),
        { showProcess: true, language: "zh-CN" },
      ),
    ).toEqual({
      label: "正在派发任务…",
      elapsedSuffix: null,
    });

    expect(
      resolveLiveWaitStatus(
        baseLive({
          activeTools: [
            {
              callId: "c-mcp-mem",
              name: "Run mcp_kulo-brain_kulo_memory",
              actionMeta: { category: "other", labelKey: "memory_access", status: "running" },
            },
          ],
        }),
        { showProcess: true, language: "en" },
      ),
    ).toEqual({
      label: "Accessing memory…",
      elapsedSuffix: null,
    });

    expect(
      resolveLiveWaitStatus(
        baseLive({
          activeTools: [
            {
              callId: "c-search",
              name: "search_web",
            },
          ],
        }),
        { showProcess: true, language: "zh-CN" },
      ),
    ).toEqual({
      label: "正在搜索…",
      elapsedSuffix: null,
    });

    expect(resolveToolActionLabel({ name: "kulo_memory", actionMeta: { labelKey: "memory_access", status: "running" }, running: true, language: "zh-CN" })).toBe("正在访问记忆");
    expect(resolveToolActionLabel({ name: "kulo_memory", actionMeta: { labelKey: "memory_access", status: "ok" }, running: false, language: "zh-CN" })).toBe("访问记忆");
    expect(resolveToolActionLabel({ name: "kulo_memory", actionMeta: { labelKey: "memory_access", status: "ok" }, running: false, language: "en" })).toBe("Accessed memory");
    expect(resolveToolActionLabel({ name: "kulo_tasks", running: true, language: "en" })).toBe("Checking task status");
  });
});
