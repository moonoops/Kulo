import { describe, expect, it } from "vitest";
import {
  formatReplyHandoff,
  isReplyFailureNotice,
  parseReplyFailureSignal,
  type ChatDisplayItem,
} from "@kulo/protocol";

const notice = (meta: Record<string, unknown>): ChatDisplayItem => ({
  role: "system_note", id: 45713, text: "private original",
  replyTo: { role: "user", messageId: 45701, text: "private reply" },
  meta: { sourceMessageId: 45701, ...meta },
});

const expectedSignals = [
  ["authority_changed", "权限或控制权变更", "authority change"],
  ["reasoning_state_rejected", "推理状态被拒绝", "reasoning state rejection"],
  ["upstream_http_401", "上游 HTTP 401", "upstream HTTP 401"],
  ["upstream_http_403", "上游 HTTP 403", "upstream HTTP 403"],
  ["upstream_http_429", "上游 HTTP 429", "upstream HTTP 429"],
  ["upstream_http_5xx", "上游 HTTP 5xx", "upstream HTTP 5xx"],
  ["connection_error", "连接错误", "connection error"],
] as const;

describe("local reply failure handoff", () => {
  it("exports only known labels and a numeric release, independent of the current Hub and submitted text", () => {
    const sample = notice({ failureTaskId: 56127, failureStage: "model_start",
      timeoutCategory: "first_response_timeout", hubVersion: "0.1.14", details: "private path" });
    const copy = formatReplyHandoff(sample, "en")!;
    for (const field of ["0.1.14", "model startup", "first response timeout", "root cause is unknown", "Synthetic reproduction"]) {
      expect(copy).toContain(field);
    }
    expect(copy).not.toMatch(/private|45713|45701|56127/);
    expect(formatReplyHandoff({ ...sample, role: "assistant" }, "en")).toBeUndefined();
    expect(formatReplyHandoff(notice({ failureStage: "model_stream" }), "en")).toBeUndefined();
    for (const stage of ["admission", "external"]) {
      expect(formatReplyHandoff(notice({ failureStage: stage }), "zh-CN")).toContain("反例");
    }
  });
  it("keeps unknowns and malformed metadata out of the copied text", () => {
    const sample = { failureTaskId: 56127 };
    const redacted = formatReplyHandoff(notice(sample), "zh-CN");
    expect(redacted).toContain("Hub 版本未知");
    for (const value of ["__proto__", "constructor", "2.1.0+private", "1.2.3.4", "0.1.1\n", "1.0.1\n# private", ["1.2.3"], true]) {
      expect(formatReplyHandoff(notice({ ...sample, failureStage: value, timeoutCategory: value, hubVersion: value }), "zh-CN"))
        .toEqual(redacted);
    }
    for (const id of [0, -1, 2.5, false, "45701", Number.MAX_SAFE_INTEGER + 1]) {
      expect(formatReplyHandoff(notice({ ...sample, sourceMessageId: id }), "en")).toBeUndefined();
      expect(formatReplyHandoff(notice({ failureTaskId: id }), "en")).toBeUndefined();
    }
  });
  it("validates only the seven allowlisted failure signals and keeps notice detection unchanged", () => {
    for (const [signal] of expectedSignals) {
      expect(parseReplyFailureSignal(signal)).toBe(signal);
    }
    for (const invalid of [
      undefined, null, "", "unknown", "upstream_http_400", "upstream_http_500",
      "upstream_http_401 ", " upstream_http_401", "UPSTREAM_HTTP_401",
      "connection error", "connection_error\n", "builtin", "acp",
      "__proto__", "constructor", "toString", "valueOf", "hasOwnProperty",
      401, true, false, [], ["connection_error"], {},
      { toString: () => "connection_error" }, new String("connection_error"), Symbol("connection_error"),
    ]) {
      expect(parseReplyFailureSignal(invalid)).toBeUndefined();
    }
    expect(formatReplyHandoff(notice({ failureStage: "model_stream", path: "acp", failureSignal: "upstream_http_401" }), "en")).toBeUndefined();
  });
  it("uses a shared verification plan for all recorded signals in both languages", () => {
    const builtinSample = notice({
      failureTaskId: 56127, path: "builtin", failureStage: "model_stream",
      timeoutCategory: "idle_timeout", failureSignal: "connection_error",
    });
    const builtinZh = formatReplyHandoff(builtinSample, "zh-CN")!;
    const builtinEn = formatReplyHandoff(builtinSample, "en")!;
    for (const requiredZh of [
      "Hub 版本未知", "不能据此推定当前已升级", "记录路径为内置", "模型输出", "停流超时",
      "可观测信号为连接错误", "根因未知", "合成复现", "保留首次失败",
      "原路径", "仅改代码", "本机通过", "实际目标版本", "复发", "未确认动作不可自动重放", "反例",
    ]) {
      expect(builtinZh).toContain(requiredZh);
    }
    for (const requiredEn of [
      "does not prove the Hub has been upgraded", "The recorded path was built-in.", "model output",
      "idle timeout", "The observed signal was connection error.",
      "root cause is unknown", "Synthetic reproduction", "Keep the first failure", "original path",
      "code changes", "local passes", "actual target Hub version", "recurs",
      "unconfirmed actions are not replayed automatically", "counterexamples",
    ]) {
      expect(builtinEn).toContain(requiredEn);
    }
    expect(builtinZh).not.toMatch(/builtin|connection_error|model_stream|idle_timeout|2 \+ 3|3 \+ 4|[:：;；]/);
    expect(builtinEn).not.toMatch(/builtin|connection_error|model_stream|idle_timeout|2 \+ 3|3 \+ 4|[:：;；]/);
    const acpSample = notice({ failureTaskId: 56127, path: "acp", hubVersion: "0.2.0" });
    const acpZh = formatReplyHandoff(acpSample, "zh-CN")!;
    const acpEn = formatReplyHandoff(acpSample, "en")!;
    expect(acpZh).toContain("记录路径为 ACP");
    expect(acpZh).toContain("0.2.0");
    expect(acpZh).not.toContain("acp");
    expect(acpEn).toContain("The recorded path was ACP.");
    expect(acpEn).not.toContain("acp");
    const baselineBodyZh = builtinZh.slice(builtinZh.indexOf("\n## "));
    const baselineBodyEn = builtinEn.slice(builtinEn.indexOf("\n## "));
    for (const [rawSignal, zhLabel, enLabel] of expectedSignals) {
      const sample = notice({ failureTaskId: 56127, path: "acp", failureSignal: rawSignal });
      const zh = formatReplyHandoff(sample, "zh-CN")!;
      const en = formatReplyHandoff(sample, "en")!;
      expect(zh).toContain(`可观测信号为${zhLabel}`);
      expect(en).toContain(`The observed signal was ${enLabel}.`);
      expect(zh).not.toContain(rawSignal);
      expect(en).not.toContain(rawSignal);
      expect(zh.slice(zh.indexOf("\n## "))).toEqual(baselineBodyZh);
      expect(en.slice(en.indexOf("\n## "))).toEqual(baselineBodyEn);
    }
  });
  it("rejects hostile path and signal metadata, prototype inheritance, and private diagnostic fields", () => {
    const base = { failureTaskId: 56127 };
    const redactedZh = formatReplyHandoff(notice(base), "zh-CN")!;
    const redactedEn = formatReplyHandoff(notice(base), "en")!;
    expect(redactedZh).toContain("记录路径为未知");
    expect(redactedZh).toContain("可观测信号为未知");
    expect(redactedZh).not.toMatch(/内置|ACP/);
    expect(redactedEn).toContain("The recorded path was unknown.");
    expect(redactedEn).toContain("The observed signal was unknown.");
    expect(redactedEn).not.toMatch(/built-in|ACP/);
    for (const value of [
      "__proto__", "constructor", "prototype", "toString", "acp\n# injected",
      "upstream_http_401\n# injected", "upstream_http_500", "BUILTIN",
      ["acp"], ["connection_error"], { toString: () => "connection_error" }, null, 401,
    ]) {
      const malformed = notice({ ...base, path: value, failureSignal: value, failureStage: value, timeoutCategory: value, hubVersion: value });
      expect(formatReplyHandoff(malformed, "zh-CN")).toEqual(redactedZh);
      expect(formatReplyHandoff(malformed, "en")).toEqual(redactedEn);
    }
    const inheritedMeta = Object.assign(
      Object.create({ failureStage: "model_start", timeoutCategory: "idle_timeout", hubVersion: "9.9.9", path: "acp", failureSignal: "upstream_http_401" }),
      { sourceMessageId: 45701, failureTaskId: 56127 },
    ) as Record<string, unknown>;
    expect(formatReplyHandoff({ ...notice({}), meta: inheritedMeta }, "zh-CN")).toEqual(redactedZh);
    expect(formatReplyHandoff({ ...notice({}), meta: inheritedMeta }, "en")).toEqual(redactedEn);
    const nullProtoMeta = Object.assign(Object.create(null), {
      sourceMessageId: 45701, failureTaskId: 56127, path: "builtin", failureSignal: "connection_error",
    }) as Record<string, unknown>;
    const nullProtoNotice = { ...notice({}), meta: nullProtoMeta };
    expect(isReplyFailureNotice(nullProtoNotice)).toBe(true);
    expect(formatReplyHandoff(nullProtoNotice, "zh-CN")).toEqual(formatReplyHandoff(notice({ failureTaskId: 56127, path: "builtin", failureSignal: "connection_error" }), "zh-CN"));
    const clean = notice({ failureTaskId: 56127, hubVersion: "0.1.14", path: "acp", failureStage: "model_stream", timeoutCategory: "idle_timeout", failureSignal: "upstream_http_401" });
    const hostile: ChatDisplayItem = {
      role: "system_note", id: 45713, text: "private message and file",
      replyTo: { role: "user", messageId: 45701, text: "confidential user prompt" },
      meta: {
        sourceMessageId: 45701, failureTaskId: 56127, hubVersion: "0.1.14",
        path: "acp", failureStage: "model_stream", timeoutCategory: "idle_timeout", failureSignal: "upstream_http_401",
        error: "401 Unauthorized from https://internal.example/v1/chat", stack: "Error: secret at /srv/hub/secret.ts:99",
        token: "private-credential", sessionId: "sess-private-999", details: "[malicious](https://evil.example)",
        screenshot: "private-image", command: "private-argument", health: "private-value", reasoning: "hidden-trace",
      },
    };
    for (const lang of ["zh-CN", "en"] as const) {
      const copy = formatReplyHandoff(hostile, lang)!;
      expect(copy).toEqual(formatReplyHandoff(clean, lang));
      expect(copy).not.toMatch(/private-credential|private message|confidential|internal\.example|evil\.example|sess-private|45713|45701|56127|upstream_http_401|model_stream|idle_timeout|\bacp\b/);
    }
  });
});
