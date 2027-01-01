import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { mockArtifactDevice, previewJpeg } from "./helpers/artifact-preview.js";
import {
  allToolResults, allUserText, collectContextTools, createHubFixture,
  reportTurn, sendAndWait, toolResultText, toolTurn, waitForTopicSettled,
} from "./helpers/hub-harness.js";

const html = "<!doctype html><p>INTERNAL_PAGE</p>";
const name = "chart.html";

it.each(["text", "delegated", "unavailable", "edited"])("relays only observations of the selected HTML (%s)", async mode => {
  const delegated = mode === "delegated", enabled = mode !== "unavailable";
  let step = 0, child = "", member = "", manifest = "", review = "", relay = "", receipt = "";
  let artifactStep = 0, discovered = false, observation = "", original = "", discovery = "";
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } },
    scripted: { models: [{ id: "test-model", input: delegated ? ["text", "image"] : ["text"] }] },
    orchestrator: [
      toolTurn("kulo_dispatch", { command_id: "chart", inline_wait_ms: 0 }),
      "已开始",
      ctx => {
        relay = allUserText(ctx);
        manifest = relay.split("\n").find(line => line.startsWith('[{"asset_id"')) ?? "[]";
        return toolTurn("kulo_publish_asset", { asset_id: JSON.parse(manifest)[0]?.asset_id ?? "unavailable" });
      },
      ctx => {
        receipt = toolResultText(allToolResults(ctx, "kulo_publish_asset").at(-1));
        return "文件已发出";
      },
    ],
    worker: async ctx => {
      if (delegated && collectContextTools(ctx).has("kulo_work")) {
        const last = toolResultText(allToolResults(ctx, "kulo_work").at(-1));
        switch (step++) {
          case 0: return toolTurn("kulo_work", { action: "delegate", member_id: member, goal: "制作图表" });
          case 1: child = JSON.parse(last).task_id; return toolTurn("kulo_work", { action: "wait" });
          case 2: return toolTurn("kulo_work", { action: "inspect", task_id: child });
          case 3:
            review = last;
            return toolTurn("kulo_work", { action: "inspect", task_id: child, asset_id: JSON.parse(last).report.attachments[0].id });
          case 4:
            original = JSON.stringify(allToolResults(ctx, "kulo_work").at(-1)?.content);
            return toolTurn("kulo_work", { action: "accept", task_id: child, feedback: "已复核" });
          default: return reportTurn("图表已整理");
        }
      }
      switch (artifactStep++) {
        case 0: return toolTurn("write", { path: name, content: html });
        case 1: return toolTurn("tool_search", { query: "kulo_artifact", limit: 1 });
        case 2:
          discovered = collectContextTools(ctx).has("kulo_artifact");
          discovery = toolResultText(allToolResults(ctx, "tool_search").at(-1));
          if (discovered) return toolTurn("kulo_artifact", { action: "preview", path: name, widths: [360] });
          break;
        case 3:
          observation = JSON.stringify(allToolResults(ctx, "kulo_artifact").at(-1)?.content);
          if (mode === "edited") return toolTurn("write", { path: name, content: html.replace("PAGE", "EDIT") });
      }
      return reportTurn(delegated ? "PRIVATE_CHILD" : "图表已整理", { files: [{ path: name }] });
    },
  });
  const render = mockArtifactDevice(hub, enabled);
  if (delegated) member = (await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "",
    assistant: { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "off" } })).id;
  await sendAndWait(hub, delegated ? "让 Neon 制作并发送 HTML 图表" : "制作并发送 HTML 图表");
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "文件已发出"));
  expect(discovered, discovery).toBe(enabled);
  expect(render, observation).toHaveBeenCalledTimes(enabled ? 1 : 0);
  if (enabled) {
    expect(render.mock.calls[0]![1]).toEqual({ html, widths: [360], images: delegated, motion: false });
    expect(observation).toContain("391");
    expect(observation.includes(previewJpeg)).toBe(delegated);
    if (!delegated) expect(observation).toContain("没有提供截图");
  }
  expect(receipt).toContain("published");
  expect(JSON.parse(manifest)).toHaveLength(1);
  const id = JSON.parse(manifest)[0].asset_id;
  expect(relay.includes("391px")).toBe(enabled && mode !== "edited");
  expect(relay.includes("页面异常 1")).toBe(enabled && mode !== "edited");
  expect(relay).not.toMatch(/INTERNAL_PAGE|PRIVATE_CHILD|ev:preview/);
  expect(scripted!.calls.filter(c => c.role === "orchestrator").every(c => !collectContextTools(c.ctx).has("kulo_artifact"))).toBe(true);
  expect(JSON.stringify(await hub.harness.snapshot(KuloStateDoc, BG))).not.toContain(previewJpeg);
  expect(relay).not.toContain(previewJpeg);
  if (delegated) {
    expect(JSON.parse(review).artifact_previews).toEqual([expect.objectContaining({ asset_id: id, summary: expect.stringContaining("391px") })]);
    expect(review).not.toContain(previewJpeg);
    expect(original).toContain(previewJpeg);
    expect(original).toContain("INTERNAL_PAGE");
  }
  expect(view.messages.flatMap(m => m.parts ?? []).filter(p => "assetId" in p)).toHaveLength(1);
});
