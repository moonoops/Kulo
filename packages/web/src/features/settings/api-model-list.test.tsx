import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ProviderModelItem } from "@kulo/protocol";
import { AddedModelsPane, AvailableModelsPane, buildManualModelConfig } from "./api-model-list";
import { toProviderModelItem } from "./settings-helpers";

const model = toProviderModelItem({ id: "refresh-retained-model" });
const noop = () => {};
const renderAvail = ({ loading = false, hasFetched = true, models = [model], total = models.length, error, officialCatalog = false }: {
  loading?: boolean; hasFetched?: boolean; models?: ProviderModelItem[]; total?: number; error?: string; officialCatalog?: boolean;
} = {}) => renderToStaticMarkup(
  <AvailableModelsPane
    compact={false} models={models} total={total} selectedKeys={new Set([model.id])}
    loading={loading} hasFetched={hasFetched} error={error} officialCatalog={officialCatalog}
    search="" onSearch={noop} disabled={false} onDiscover={noop} onSelectionChange={noop}
  />,
);

describe("available model refresh", () => {
  it("identifies public documentation as an official catalog without claiming account access", () => {
    const html = renderAvail({ officialCatalog: true });
    for (const s of ['aria-label="官方模型目录"', 'aria-label="官方模型目录列表"', "刷新目录"]) expect(html).toContain(s);
    expect(html).not.toContain("可用模型");
  });

  it("uses a full loading placeholder only before a catalog has been fetched", () => {
    const html = renderAvail({ loading: true, hasFetched: false, models: [] });
    expect(html).toContain('aria-label="正在获取模型列表"');
    expect(html).not.toContain('aria-label="可用模型列表"');
    expect(html).not.toContain("尚未获取模型列表");
  });

  it("retains the list, selected model and count while fetching again", () => {
    const html = renderAvail({ loading: true });
    for (const s of ['aria-busy="true"', 'data-pending="true"', 'aria-label="可用模型列表"', model.id, 'aria-selected="true"']) expect(html).toContain(s);
    expect(html).toMatch(/>1<\/span>/);
    expect(html).not.toContain('aria-label="正在获取模型列表"');
  });

  it("keeps the last fetched models visible when a refresh fails", () => {
    const html = renderAvail({ error: "目录读取失败" });
    for (const s of ["目录读取失败", "kulo-model-pane-footer", 'role="alert"', 'aria-label="可用模型列表"', model.id]) expect(html).toContain(s);
    expect(html.indexOf('role="alert"')).toBeGreaterThan(html.indexOf('aria-label="可用模型列表"'));
  });

  it("retains the existing empty or filtered state during a refresh", () => {
    expect(renderAvail({ loading: true, models: [] })).toContain("远端未返回可用模型");
    expect(renderAvail({ loading: true, models: [], total: 3 })).toContain("没有匹配的模型");
    expect(renderAvail({ loading: true, models: [] })).not.toContain('aria-label="正在获取模型列表"');
  });

  it("renders multi-purpose filter tabs, type badges, and type-specific parameter defaults", () => {
    const tts = buildManualModelConfig("gpt-4o-mini-tts", "tts", "openai-completions");
    const fishTts = buildManualModelConfig("s3-pro-free", "tts", "openai-completions", "fish-audio");
    const live = buildManualModelConfig("gemini-4-live", "live", "google-generative-ai", "google");
    expect(tts).toMatchObject({ purpose: "tts", protocolAdapter: "openai-speech" });
    expect(fishTts).toMatchObject({ purpose: "tts", protocolAdapter: "fish-tts", voices: ["default"] });
    expect(live).toMatchObject({ purpose: "live", protocolAdapter: "gemini-live" });

    const addedHtml = renderToStaticMarkup(
      <AddedModelsPane
        compact={false} models={[{ id: "gpt-5", contextWindow: 256_000 }, tts, live]} total={3}
        availableModels={[]} api="openai-completions" expandedId={null} onExpandedChange={noop}
        search="" onSearch={noop} disabled={false} manualModelId="" onManualModelIdChange={noop}
        onAddManual={noop} onUpdate={noop} onRemove={noop} purposeFilter="all" onPurposeFilterChange={noop}
      />,
    );
    for (const s of ["256K", "TTS", "Live"]) expect(addedHtml).toContain(s);
  });
});
