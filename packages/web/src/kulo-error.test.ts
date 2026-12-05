import { afterEach, describe, expect, it } from "vitest";
import { describeLocalizedKuloError } from "./kulo-error";
import { setLanguage } from "./kulo-i18n";

afterEach(() => {
  setLanguage("zh-CN");
});

describe("describeLocalizedKuloError for Main Brain ACP failures", () => {
  const longZhGuidance =
    "刚才 Antigravity 的订阅额度暂时用完了，我不会自动切去消耗你的付费 API。当前可用备选：其他在线 Antigravity 节点：MacBook Pro；已连接外部客户端：Codex (Mac mini)；已配置 API 供应商：api-openai/gpt-5。你可以稍等额度刷新，或在「设置 → 模型」手动切回其他模型继续，这段提示故意超过一百八十字以确保不会被错误截断。";
  const longEnGuidance =
    "Antigravity subscription quota is temporarily exhausted and Kulo did not fall back to your paid API. Available alternatives: Other online Antigravity nodes: MacBook Pro; Connected external clients: Codex (Mac mini); Configured API provider: api-openai/gpt-5. Wait for quota to refresh or switch manually in Settings -> Models without losing any dynamic guidance.";

  const cases = [
    {
      reason: "main_brain_quota",
      kind: "quota",
      retryable: true,
      zhTitle: "Antigravity 配额已达上限",
      enTitle: "Antigravity quota reached",
    },
    {
      reason: "main_brain_offline",
      kind: "gateway_unavailable",
      retryable: true,
      zhTitle: "Antigravity 设备离线",
      enTitle: "Antigravity device offline",
    },
    {
      reason: "main_brain_auth",
      kind: "auth",
      retryable: true,
      zhTitle: "Antigravity 登录已过期",
      enTitle: "Antigravity sign-in expired",
    },
    {
      reason: "main_brain_isolation",
      kind: "forbidden",
      retryable: false,
      zhTitle: "Antigravity 隔离校验未通过",
      enTitle: "Antigravity isolation check failed",
    },
    {
      reason: "main_brain",
      kind: "unknown",
      retryable: true,
      zhTitle: "Antigravity 主对话中断",
      enTitle: "Antigravity main chat interrupted",
    },
  ] as const;

  it.each(cases)(
    "localizes $reason in ZH and EN while preserving full dynamic server guidance and retryability",
    ({ reason, kind, retryable, zhTitle, enTitle }) => {
      setLanguage("zh-CN");
      const zh = describeLocalizedKuloError({ reason, detail: longZhGuidance, modelId: "gemini-4-neon" });
      expect(zh.kind).toBe(kind);
      expect(zh.title).toBe(zhTitle);
      expect(zh.hint).toBe(longZhGuidance);
      expect(zh.hint.length).toBeGreaterThan(180);
      expect(zh.retryable).toBe(retryable);
      expect(zh.suggestModelSettings).toBe(true);
      expect(zh.isUserAbort).toBe(false);
      expect(zh.rawDetail).toBeUndefined();

      setLanguage("en");
      const en = describeLocalizedKuloError({ reason, detail: longEnGuidance, modelId: "gemini-4-neon" });
      expect(en.kind).toBe(kind);
      expect(en.title).toBe(enTitle);
      expect(en.hint).toBe(longEnGuidance);
      expect(en.hint).toContain("MacBook Pro");
      expect(en.retryable).toBe(retryable);
      expect(en.suggestModelSettings).toBe(true);
      expect(en.rawDetail).toBeUndefined();
    },
  );

  it("falls back to concise localized guidance when detail is empty, redacts secrets, and keeps distinct rawMessage as rawDetail", () => {
    setLanguage("en");
    const emptyEn = describeLocalizedKuloError({ reason: "main_brain_offline" });
    expect(emptyEn.title).toBe("Antigravity device offline");
    expect(emptyEn.hint).toContain("Antigravity");
    expect(emptyEn.hint).not.toMatch(/[\u4e00-\u9fff]/);
    expect(emptyEn.rawDetail).toBeUndefined();

    const secretEn = describeLocalizedKuloError({
      reason: "main_brain_auth",
      detail: "Session expired for sk-secretkey1234567890. Please sign in again.",
    });
    expect(secretEn.hint).not.toContain("sk-secretkey1234567890");
    expect(secretEn.hint).toContain("sk-••••");
    expect(secretEn.rawDetail).toBeUndefined();

    const withRaw = describeLocalizedKuloError({
      reason: "main_brain_quota",
      detail: "Antigravity quota reached.",
      rawMessage: "HTTP 429 RESOURCE_EXHAUSTED token=sk-secretkey1234567890",
    });
    expect(withRaw.rawDetail).toContain("HTTP 429 RESOURCE_EXHAUSTED");
    expect(withRaw.rawDetail).not.toContain("sk-secretkey1234567890");
  });
});
