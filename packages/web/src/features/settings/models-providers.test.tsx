import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CustomModelConfig, ModelConfigurationDraft, ProviderModelItem } from "@kulo/protocol";
import { makeProviderModel } from "../../../test/helpers/fixtures";
import {
  AddedModelsPane, AvailableModelsPane, ModelNativeToolsFields,
  buildManualModelConfig, modelConfigFromCatalog, nativeSearchAvailable,
} from "./api-model-list";
import { canUseModelCredential, modelCredentialScope } from "./model-configuration-card";
import { ProviderConnectionTable, type ProviderConnectionItem } from "./models-module";
import { toProviderModelItem } from "./settings-helpers";

const noop = () => {};
const has = (html: string, ...items: string[]) => { for (const s of items) expect(html).toContain(s); };
const lacks = (html: string, ...items: string[]) => { for (const s of items) expect(html).not.toContain(s); };

describe("available and added models panes", () => {
  const model = toProviderModelItem({ id: "refresh-retained-model" });
  const renderAvail = (
    over: Partial<{ loading: boolean; hasFetched: boolean; models: ProviderModelItem[]; total: number; error: string; officialCatalog: boolean }> = {},
  ) => {
    const models = over.models ?? [model];
    return renderToStaticMarkup(
      <AvailableModelsPane
        compact={false} models={models} total={over.total ?? models.length}
        selectedKeys={new Set([model.id])} loading={over.loading ?? false}
        hasFetched={over.hasFetched ?? true} error={over.error} officialCatalog={over.officialCatalog ?? false}
        search="" onSearch={noop} disabled={false} onDiscover={noop} onSelectionChange={noop}
      />,
    );
  };

  it.each<readonly [Parameters<typeof renderAvail>[0], string[], string[]]>([
    [{ officialCatalog: true }, ['aria-label="官方模型目录"', 'aria-label="官方模型目录列表"', "刷新目录"], ["可用模型"]],
    [{ loading: true, hasFetched: false, models: [] }, ['aria-label="正在获取模型列表"'], ['aria-label="可用模型列表"', "尚未获取模型列表"]],
    [
      { loading: true },
      ['aria-busy="true"', 'data-pending="true"', 'aria-label="可用模型列表"', model.id, 'aria-selected="true"'],
      ['aria-label="正在获取模型列表"'],
    ],
    [{ loading: true, models: [] }, ["远端未返回可用模型"], ['aria-label="正在获取模型列表"']],
    [{ loading: true, models: [], total: 3 }, ["没有匹配的模型"], []],
  ])("renders pane state %#", (over, want, absent) => {
    const html = renderAvail(over);
    has(html, ...want);
    lacks(html, ...absent);
    if (over?.loading && over.models === undefined) expect(html).toMatch(/>1<\/span>/);
  });

  it("places refresh failure alerts in footer below retained models and builds multi-purpose defaults", () => {
    const failed = renderAvail({ error: "目录读取失败" });
    has(failed, "目录读取失败", "kulo-model-pane-footer", 'role="alert"', 'aria-label="可用模型列表"', model.id);
    expect(failed.indexOf('role="alert"')).toBeGreaterThan(failed.indexOf('aria-label="可用模型列表"'));

    const tts = buildManualModelConfig("gpt-4o-mini-tts", "tts", "openai-completions");
    const fish = buildManualModelConfig("s3-pro-free", "tts", "openai-completions", "fish-audio");
    const live = buildManualModelConfig("gemini-4-live", "live", "google-generative-ai", "google");
    expect(tts).toMatchObject({ purpose: "tts", protocolAdapter: "openai-speech" });
    expect(fish).toMatchObject({ purpose: "tts", protocolAdapter: "fish-tts", voices: ["default"] });
    expect(live).toMatchObject({ purpose: "live", protocolAdapter: "gemini-live" });

    const added = renderToStaticMarkup(
      <AddedModelsPane
        compact={false} models={[{ id: "gpt-5", contextWindow: 256_000 }, tts, live]} total={3}
        availableModels={[]} api="openai-completions" expandedId={null} onExpandedChange={noop}
        search="" onSearch={noop} disabled={false} manualModelId="" onManualModelIdChange={noop}
        onAddManual={noop} onUpdate={noop} onRemove={noop} purposeFilter="all" onPurposeFilterChange={noop}
      />,
    );
    has(added, "256K", "TTS", "Live");
  });
});

describe("per-model native tools", () => {
  const model: CustomModelConfig = { id: "search-capable", modalities: ["text", "image"], nativeTools: { webSearch: true } };
  const catalog = makeProviderModel({
    id: model.id, name: "Search capable", api: "openai-responses",
    contextWindow: 100_000, maxTokens: 8_000, supportedThinkingLevels: ["low", "high"], nativeTools: { webSearch: true },
  });
  const renderTools = (api: string, value = model, disabled = false, official = true) =>
    renderToStaticMarkup(<ModelNativeToolsFields model={value} api={api} disabled={disabled} officialSource={official} onUpdate={noop} />);
  const sw = (html: string) => html.match(/<input\b(?=[^>]*role="switch")[^>]*>/)?.[0] ?? "";

  it("gates native search by API/source, clones drafts, and shows warning only when saved true", () => {
    for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses", "anthropic-messages"]) {
      expect(nativeSearchAvailable(api)).toBe(true);
    }
    for (const api of [undefined, "openai-completions", "google-generative-ai", "google-vertex", "bedrock-converse-stream", "unknown"]) {
      expect(nativeSearchAvailable(api)).toBe(false);
    }
    expect(nativeSearchAvailable("openai-responses", { officialSource: false })).toBe(false);
    expect(nativeSearchAvailable("openai-completions", { officialSource: true, presetId: "openrouter" })).toBe(true);

    const draft = modelConfigFromCatalog(catalog, "openai-responses");
    expect(draft.nativeTools).toEqual({ webSearch: true });
    draft.nativeTools!.webSearch = false;
    expect(catalog.nativeTools).toEqual({ webSearch: true });
    expect(modelConfigFromCatalog(catalog, "openai-responses", { officialSource: false }).nativeTools).toBeUndefined();
    expect(toProviderModelItem({ ...model, nativeTools: { webSearch: false } }, undefined, catalog).nativeTools).toEqual({ webSearch: false });
    expect(toProviderModelItem({ id: model.id }, undefined, catalog).nativeTools).toEqual({ webSearch: true });

    const ok = renderTools("openai-responses");
    has(ok, "原生工具", "联网搜索");
    lacks(ok, "已验证");
    expect(sw(ok)).toContain('checked=""');
    lacks(sw(ok), "disabled");
    expect(sw(renderTools("openai-responses", model, true))).toContain("disabled");

    for (const [api, note, official] of [
      ["openai-completions", "当前接口暂不支持原生联网搜索。", true],
      ["google-generative-ai", "当前接口不支持联网搜索与智能体工具同时使用。", true],
      ["google-vertex", "当前接口不支持联网搜索与智能体工具同时使用。", true],
      ["openai-responses", "第三方接口默认使用 Kulo 搜索工具", false],
    ] as const) {
      const on = renderTools(api, model, false, official);
      has(on, note, 'role="alert"');
      expect(sw(on)).toContain('checked=""');
      lacks(sw(on), "disabled");
      const off = renderTools(api, { ...model, nativeTools: { webSearch: false } }, false, official);
      expect(sw(off)).toContain("disabled");
      has(off, "kulo-item-description");
      lacks(off, 'role="alert"');
    }
  });
});

describe("provider connection table and credential scope", () => {
  const conn: ProviderConnectionItem = {
    id: "api-demo", name: "工作模型", protocol: "OpenAI Responses", modelCount: 3,
    authenticated: true, action: "编辑", disabled: false, onEdit: noop, onDelete: noop,
  };
  const renderTbl = (items: ProviderConnectionItem[], loading = false) =>
    renderToStaticMarkup(<ProviderConnectionTable label="API 接入" emptyLabel="暂无 API 接入" items={items} loading={loading} />);

  it("renders grid columns, busy/empty/unknown-auth states, and subscription refresh", () => {
    const html = renderTbl([conn, { ...conn, id: "api-other", name: "备用模型", authenticated: false, modelCount: 0 }]);
    expect(html).toMatch(/<table\b(?=[^>]*role="grid")(?=[^>]*aria-label="API 接入")/);
    expect(html.match(/role="columnheader"/g)).toHaveLength(4);
    expect(html.match(/role="rowheader"/g)).toHaveLength(2);
    has(
      html, "连接", "模型数量", "状态", "操作", "OpenAI Responses", "3 个模型",
      "已认证", "未认证", 'aria-label="编辑工作模型"', 'aria-label="删除备用模型"',
    );
    lacks(html, 'aria-selected="');

    const busy = renderTbl([conn, { ...conn, id: "api-other", authenticated: false }], true);
    has(busy, 'aria-busy="true"', "已认证", "未认证");
    lacks(busy, "读取认证状态");
    const btns = busy.match(/<button\b[^>]*>/g) ?? [];
    expect(btns).toHaveLength(4);
    expect(btns.every((b) => b.includes("disabled"))).toBe(true);

    has(renderTbl([], true), "加载模型连接");
    lacks(renderTbl([], true), "暂无 API 接入");
    has(renderTbl([]), "暂无 API 接入");
    for (const l of [true, false]) {
      const unk = renderTbl([{ ...conn, authenticated: null }], l);
      has(unk, "认证状态尚未读取");
      lacks(unk, "未认证", "已认证");
    }
    const sub = renderTbl([{ ...conn, name: "订阅账号", action: "刷新", pending: true, disabled: true }]);
    has(sub, 'aria-label="刷新订阅账号"', 'aria-label="删除订阅账号"', 'data-pending="true"');
    lacks(sub, 'aria-label="编辑订阅账号"');
  });

  it("binds credentials to draft ID and URL origin and rejects malformed URLs", () => {
    const d = (id: string, baseUrl: string) =>
      ({ id, provider: { id: "api-test", name: "Test", api: "openai-completions", baseUrl, models: [] } }) as Pick<ModelConfigurationDraft, "id" | "provider">;
    const orig = d("draft-a", "https://a.example/v1");
    const scope = modelCredentialScope(orig);
    expect([canUseModelCredential(scope, orig), canUseModelCredential(scope, d("draft-a", "https://a.example/v2"))]).toEqual([true, true]);
    for (const bad of [d("draft-a", "https://b.example/v1"), d("draft-b", "https://a.example/v1"), d("draft-a", "http://a.example/v1")]) {
      expect(canUseModelCredential(scope, bad)).toBe(false);
    }
    expect(canUseModelCredential(undefined, orig)).toBe(false);
    for (const url of ["", "not-a-url", "file:///tmp/config", "https://user:pass@a.example/v1"]) {
      expect(modelCredentialScope(d("draft-a", url))).toBeUndefined();
    }
  });
});
