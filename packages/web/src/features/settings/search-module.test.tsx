import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SearchPlanView, SearchSnapshot } from "@kulo/protocol";
import { SearchModule, SearchPlanFields, acceptSearchSnapshot, reorderedSearchIds, searchPlanDraft, searchPlanInput, type SearchPlanDraft } from "./search-module";

const plan: SearchPlanView = {
  id: "first", name: "Tavily 工作", adapter: "tavily", enabled: true, baseUrl: "https://mcp.tavily.com/mcp",
  hasCredential: true, revision: 3, status: "ready", createdAt: 1, updatedAt: 1,
};
const draft: SearchPlanDraft = { original: plan, name: plan.name, adapter: "tavily", baseUrl: plan.baseUrl!, apiKey: "", enabled: true };
const fields = (value: SearchPlanDraft) => renderToStaticMarkup(<SearchPlanFields draft={value} onChange={() => {}} />);
const passwordInput = (html: string) => html.match(/<input\b(?=[^>]*type="password")[^>]*>/)?.[0] ?? "";

describe("search ordering, health snapshots, and forms", () => {
  it("reorders priorities safely and accepts only monotonic revision/health snapshots", () => {
    expect(reorderedSearchIds(["a", "b", "c", "d"], new Set(["c", "d"]), "a", "before")).toEqual(["c", "d", "a", "b"]);
    expect(reorderedSearchIds(["a", "b", "c", "d"], new Set(["a"]), "c", "after")).toEqual(["b", "c", "a", "d"]);
    const ids = ["a", "b", "c"];
    expect(reorderedSearchIds(ids, new Set(["a"]), "a", "after")).toBe(ids);
    expect(reorderedSearchIds(ids, new Set(["ext"]), "b", "before")).toBe(ids);

    const ready: SearchSnapshot = { revision: 4, healthRevision: 7, plans: [plan] };
    const stale: SearchSnapshot = { revision: 4, healthRevision: 6, plans: [{ ...plan, status: "error" }] };
    const removed: SearchSnapshot = { revision: 5, healthRevision: 7, plans: [] };
    expect(acceptSearchSnapshot(ready, stale)).toBe(ready);
    expect(acceptSearchSnapshot(stale, ready)).toBe(ready);
    expect(acceptSearchSnapshot(ready, removed)).toBe(removed);
    expect(acceptSearchSnapshot(removed, { ...ready, healthRevision: 8 })).toBe(removed);
  });

  it("validates adapter credential requirements, fixed endpoints, and payload serialization", () => {
    for (const adapter of ["exa", "tavily", "brave", "duckduckgo"] as const) {
      const html = fields({ ...draft, adapter });
      expect(html).not.toContain("搜索模型");
    }
    const exa = fields({ ...draft, original: undefined, adapter: "exa", baseUrl: "https://mcp.exa.ai/mcp" });
    expect(exa).toContain("免费搜索可留空");
    expect(passwordInput(exa)).not.toContain("required");
    const duck = fields({ ...draft, original: undefined, adapter: "duckduckgo" });
    expect(duck).not.toContain("API Key");
    expect(duck).not.toContain('type="url"');

    expect(searchPlanInput(draft)).not.toHaveProperty("apiKey");
    expect(searchPlanInput({ ...draft, apiKey: "  new-key  " })).toHaveProperty("apiKey", "new-key");
    expect(passwordInput(fields(draft))).not.toContain("required");
    expect(passwordInput(fields({ ...draft, original: undefined }))).toContain("required");
    expect(passwordInput(fields({ ...draft, original: undefined, adapter: "brave" }))).toContain("required");
    expect(passwordInput(fields({ ...draft, baseUrl: "https://other.example/mcp" }))).toContain("required");

    const legacyBrave = searchPlanDraft({ ...plan, adapter: "brave", baseUrl: "https://legacy.example/v1", hasCredential: false, status: "needs_auth" });
    expect(legacyBrave.baseUrl).toBe("https://api.search.brave.com");
    expect(passwordInput(fields(legacyBrave))).toContain("required");
    expect(searchPlanInput({ ...draft, adapter: "duckduckgo", apiKey: "ignored" })).not.toHaveProperty("apiKey");
  });

  it("renders loading, empty, prioritized rows, status chips, and single failure lines", () => {
    const empty = renderToStaticMarkup(<SearchModule snapshot={{ revision: 1, plans: [] }} connected onRefresh={() => {}} />);
    expect(empty).toContain("尚未添加搜索方案");
    expect(empty).not.toContain("加载搜索配置");
    expect(renderToStaticMarkup(<SearchModule connected onRefresh={() => {}} />)).toContain("加载搜索配置");

    const custom = { ...plan, name: "日常搜索", adapter: "exa" as const, hasCredential: false, status: "unverified" as const };
    const html = renderToStaticMarkup(<SearchModule snapshot={{ revision: 5, plans: [custom, { ...plan, id: "second", name: "Tavily 备用" }] }} connected onRefresh={() => {}} />);
    const header = html.match(/class="kulo-search-plan-head[^"]*"[^>]*>(.*?)<\/div>/)?.[1] ?? "";
    expect([...header.matchAll(/<span\b[^>]*>(.*?)<\/span>/g)].map((m) => m[1])).toEqual(["", "优先级", "方案名称", "搜索服务", "状态", "启用", "操作"]);
    expect(html).toContain("优先级 1");
    expect(html).toContain("优先级 2");
    expect(html).toContain("测试日常搜索");
    expect(html).toContain("重新测试Tavily 备用");
    expect(html).toContain("免费");

    const failed: SearchPlanView = { ...plan, status: "error", error: "连接失败详情", failure: { kind: "network", message: "连接失败详情", retryable: true } };
    const failedHtml = renderToStaticMarkup(<SearchModule snapshot={{ revision: 5, healthRevision: 1, plans: [failed] }} connected onRefresh={() => {}} />);
    expect(failedHtml.split("连接失败详情")).toHaveLength(2);
    expect(failedHtml).toContain("连接失败");
  });
});
