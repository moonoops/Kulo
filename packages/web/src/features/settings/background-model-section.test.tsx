import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AssistantBackgroundModelStatus } from "@kulo/protocol";
import { BackgroundModelSection } from "./background-model-section";
import { toProviderModelItem, type ProviderModelGroup } from "./settings-helpers";

const groups: ProviderModelGroup[] = [{
  providerId: "api-deepseek",
  label: "DeepSeek",
  models: [
    toProviderModelItem({ id: "deepseek-chat", name: "DeepSeek Chat", reasoning: false }),
    toProviderModelItem({ id: "deepseek-reasoner", name: "DeepSeek Reasoner", reasoning: true }),
  ],
}];

const renderBg = (backgroundModel: AssistantBackgroundModelStatus, localHost = true) =>
  renderToStaticMarkup(
    <BackgroundModelSection
      groups={groups} connected modelRevision={backgroundModel.revision}
      providersSignature="api-deepseek:1:api_key:2"
      initialView={{ backgroundModel, localHost }}
    />,
  );

describe("BackgroundModelSection", () => {
  it("renders concise single-row auto mode with help popover trigger and no model combobox", () => {
    const html = renderBg({ mode: "auto", running: true, revision: 1 });
    expect(html).toContain("后台处理模型");
    expect(html).toContain('aria-label="后台处理模型说明"');
    expect(html).toContain("跟随默认模型");
    expect(html).not.toContain('data-slot="combo-box"');
    expect(html).not.toContain("思考强度");
  });

  it("renders provider + model combobox (without thinking effort) for kulo-provider and surfaces unavailable fallback warnings", () => {
    const okHtml = renderBg({ mode: "kulo-provider", providerId: "api-deepseek", modelId: "deepseek-chat", running: true, revision: 2 });
    expect(okHtml).toContain("DeepSeek");
    expect(okHtml).toContain('data-slot="combo-box"');
    expect(okHtml).not.toContain("思考强度");

    const staleHtml = renderBg({
      mode: "kulo-provider", providerId: "api-removed", modelId: "old-mini", running: false,
      error: "已选后台模型不可用，当前临时回退至默认模型", revision: 3,
    });
    for (const text of ["api-removed（不可用）", "old-mini（未添加）", "已选后台模型不可用，当前临时回退至默认模型", "切回默认"]) {
      expect(staleHtml).toContain(text);
    }
  });

  it("renders local/host managed runtime states, restart action when stopped, and clickable cancel during deploy", () => {
    const runningHtml = renderBg({
      mode: "local-managed", engine: "omlx", modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit", running: true, revision: 4,
    });
    for (const text of ["本机托管（oMLX）", "mlx-community/Qwen3-4B-Instruct-2507-4bit", "运行中", "切回默认"]) expect(runningHtml).toContain(text);
    expect(runningHtml).not.toContain("重新启动");

    const stoppedHtml = renderBg({
      mode: "local-managed", engine: "ollama", modelId: "qwen3:4b", running: false, error: "ollama 进程已退出", revision: 5,
    }, false);
    for (const text of ["主机托管（Ollama）", "未运行", "重新启动", "ollama 进程已退出"]) expect(stoppedHtml).toContain(text);

    const deployingHtml = renderBg({
      mode: "auto", engine: "omlx", modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit", running: false, revision: 6,
      job: { id: "amb-1", operation: "deploy", status: "running", progress: "正在拉起 omlx 并加载 mlx-community/Qwen3-4B-Instruct-2507-4bit…", updatedAt: Date.now() },
    });
    expect(deployingHtml).toContain("正在拉起 omlx");
    expect(deployingHtml).toContain("取消并切回默认");
    const cancelBtn = deployingHtml.match(/<button\b[^>]*>取消并切回默认<\/button>/)?.[0] ?? "";
    expect(cancelBtn).not.toContain("disabled");
  });
});
