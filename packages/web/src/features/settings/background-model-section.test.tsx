import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AssistantBackgroundModelStatus } from "@kulo/protocol";
import { BackgroundModelSection } from "./background-model-section";
import { toProviderModelItem, type ProviderModelGroup } from "./settings-helpers";

const has = (html: string, ...items: string[]) => { for (const s of items) expect(html).toContain(s); };
const lacks = (html: string, ...items: string[]) => { for (const s of items) expect(html).not.toContain(s); };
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
      providersSignature="api-deepseek:1:api_key:2" initialView={{ backgroundModel, localHost }}
    />,
  );

describe("BackgroundModelSection", () => {
  it.each<readonly [string, AssistantBackgroundModelStatus, boolean, string[], string[]]>([
    ["auto mode", { mode: "auto", running: true, revision: 1 }, true,
      ["后台处理模型", 'aria-label="后台处理模型说明"', "跟随默认模型"], ['data-slot="combo-box"', "思考强度"]],
    ["kulo-provider active", { mode: "kulo-provider", providerId: "api-deepseek", modelId: "deepseek-chat", running: true, revision: 2 }, true,
      ["DeepSeek", 'data-slot="combo-box"'], ["思考强度"]],
    ["kulo-provider unavailable fallback",
      { mode: "kulo-provider", providerId: "api-removed", modelId: "old-mini", running: false, error: "已选后台模型不可用，当前临时回退至默认模型", revision: 3 }, true,
      ["api-removed（不可用）", "old-mini（未添加）", "已选后台模型不可用，当前临时回退至默认模型", "切回默认"], []],
    ["local managed running", { mode: "local-managed", engine: "omlx", modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit", running: true, revision: 4 }, true,
      ["本机托管（oMLX）", "mlx-community/Qwen3-4B-Instruct-2507-4bit", "运行中", "切回默认"], ["重新启动"]],
    ["host managed stopped", { mode: "local-managed", engine: "ollama", modelId: "qwen3:4b", running: false, error: "ollama 进程已退出", revision: 5 }, false,
      ["主机托管（Ollama）", "未运行", "重新启动", "ollama 进程已退出"], []],
  ])("renders %s", (_name, status, localHost, want, absent) => {
    const html = renderBg(status, localHost);
    has(html, ...want);
    lacks(html, ...absent);
  });

  it("keeps cancel-and-reset clickable while a deploy job is running", () => {
    const html = renderBg({
      mode: "auto", engine: "omlx", modelId: "mlx-community/Qwen3-4B-Instruct-2507-4bit", running: false, revision: 6,
      job: { id: "amb-1", operation: "deploy", status: "running", progress: "正在拉起 omlx 并加载 mlx-community/Qwen3-4B-Instruct-2507-4bit…", updatedAt: Date.now() },
    });
    has(html, "正在拉起 omlx", "取消并切回默认");
    expect(html.match(/<button\b[^>]*>取消并切回默认<\/button>/)?.[0] ?? "").not.toContain("disabled");
  });
});
