import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ExternalClientConnection, RolePreset } from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { AgentPresetFields, applyEscalationModelChange, applyExternalModelChange } from "./agent-preset-fields";
import { SETTINGS_MODULES, toProviderModelItem, type ProviderModelGroup } from "./settings-helpers";

const defaultModel = {
  ...makeSettings().blocks.model.value,
  baseUrl: "http://127.0.0.1:9/v1", defaultProvider: "api-demo", defaultModel: "demo-model", thinkingLevel: "careful",
};
const groups: ProviderModelGroup[] = [{
  providerId: "api-demo", label: "Demo",
  models: [toProviderModelItem({ id: "demo-model", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] })],
}];
const agent: RolePreset = {
  id: "analyst", label: "数据分析师", readOnly: true, allowSubagents: true,
  whenToUse: "核实统计分析与数据质量。", prompt: "先核实数据来源，再完成分析。",
  thinkingLevel: "auto", enabled: true,
};
const renderFields = ({ value = agent, availableGroups = groups, isCreating = false, isDisabled = false }: {
  value?: RolePreset; availableGroups?: ProviderModelGroup[]; isCreating?: boolean; isDisabled?: boolean;
} = {}) => renderToStaticMarkup(
  <AgentPresetFields value={value} onChange={() => {}} groups={availableGroups} defaultModel={defaultModel} isCreating={isCreating} isDisabled={isDisabled} />,
);

describe("agent settings fields", () => {
  it("offers the same complete configuration when creating and editing an agent", () => {
    const edit = renderFields();
    const create = renderFields({ isCreating: true });
    for (const html of [edit, create]) {
      for (const label of ["智能体名称", "只读模式", "允许子智能体", "智能体模型", "默认思考强度", "遇卡升级模型", "负责任务", "智能体系统提示词", agent.label, agent.whenToUse, agent.prompt, "kulo-form-field"]) {
        expect(html).toContain(label);
      }
      expect(html.match(/role="switch"/g)).toHaveLength(2);
      expect(html.match(/aria-haspopup="listbox"/g)).toHaveLength(3);
      for (const banned of ["kulo-settings-list", "kulo-settings-row", 'role="radio']) expect(html).not.toContain(banned);
    }
    expect(create).toContain("智能体标识");
    expect(edit).not.toContain("智能体标识");
  });

  it.each([["auto", "自动"], ["careful", "仔细思考"]])("displays %s effort using its model label", (thinkingLevel, expectedLabel) => {
    const html = renderFields({ value: { ...agent, thinkingLevel } });
    expect(html).toContain(expectedLabel);
    expect(html).not.toContain('role="radio');
  });

  it("keeps a saved model and effort visible when the model catalog is unavailable", () => {
    const html = renderFields({ value: { ...agent, provider: "api-missing", modelId: "saved-model", thinkingLevel: "saved-effort" }, availableGroups: [] });
    expect(html).toContain("saved-model");
    expect(html).toContain("saved-effort");
  });

  it("counts Chinese characters and emoji without limiting task or prompt input", () => {
    const html = renderFields({ value: { ...agent, whenToUse: "中文😀", prompt: "测试代码🚀完成" } });
    expect(html).toMatch(/3\s*字/);
    expect(html).toMatch(/7\s*字/);
    const textareas = html.match(/<textarea\b[^>]*>/g) ?? [];
    expect(textareas).toHaveLength(2);
    for (const ta of textareas) expect(ta).not.toMatch(/maxlength=/i);
  });

  it("disables every group while configuration is being saved", () => {
    expect(renderFields({ isDisabled: true }).match(/<fieldset\b[^>]*disabled=""/g)).toHaveLength(3);
  });

  it("provides one combined agent settings navigation entry", () => {
    const titles = SETTINGS_MODULES.map((m) => m.title);
    expect(titles.filter((title) => title === "智能体")).toHaveLength(1);
    expect(titles).not.toContain("并发与运行");
    expect(titles).not.toContain("Worker 配置");
  });

  it("hides thinking effort selector for unsupported external models like Orchestrator (Neon) and clears stale thinkingLevel on switch", () => {
    const agyClient: ExternalClientConnection = {
      id: "antigravity:local", kind: "antigravity", envId: "local", verifiedAt: 100, updatedAt: 100,
      models: [
        { id: "claude-opus", name: "Claude Opus", efforts: ["low", "medium", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "orchestrator-neon", name: "Orchestrator (Neon)", effortCapability: "unsupported" },
      ],
    };
    const agyRole: RolePreset = {
      ...agent, id: "agy-worker", externalClientId: agyClient.id,
      external: { kind: "antigravity", envId: "local", verifiedAt: 100 }, modelId: "claude-opus", thinkingLevel: "xhigh",
    };
    expect(renderToStaticMarkup(<AgentPresetFields value={agyRole} onChange={() => {}} externalClient={agyClient} />)).toContain("默认思考强度");

    const switched = applyExternalModelChange(agyRole, "orchestrator-neon", agyClient.models, "antigravity");
    expect(switched).toMatchObject({ modelId: "orchestrator-neon", thinkingLevel: "auto" });
    expect(renderToStaticMarkup(<AgentPresetFields value={switched} onChange={() => {}} externalClient={agyClient} />)).not.toContain("默认思考强度");

    const narrowed = applyExternalModelChange(agyRole, "flash", [{ id: "flash", name: "Flash", efforts: ["low", "medium"], effortCapability: "supported" }], "antigravity");
    expect(narrowed.thinkingLevel).toBe("auto");

    const unknownHtml = renderToStaticMarkup(
      <AgentPresetFields value={{ ...agyRole, modelId: undefined, thinkingLevel: "xhigh" }} onChange={() => {}} externalClient={{ ...agyClient, models: [] }} />,
    );
    expect(unknownHtml).toContain("默认思考强度");
    expect(unknownHtml).not.toContain("遇卡升级模型");
  });

  it("shows optional one-way auto-escalation selector only for built-in roles, defaults to off, and updates cleanly", () => {
    const strongGroups: ProviderModelGroup[] = [
      ...groups, { providerId: "anthropic-cloud", label: "Anthropic", models: [toProviderModelItem({ id: "claude-opus-4", reasoning: true })] },
    ];
    const defaultHtml = renderFields({ availableGroups: strongGroups });
    for (const text of ["遇卡升级模型", "关闭", "kulo-form-field"]) expect(defaultHtml).toContain(text);
    expect(defaultHtml).not.toContain("kulo-settings-list");
    expect(defaultHtml).not.toContain("kulo-settings-row");

    const escalated = applyEscalationModelChange(agent, "anthropic-cloud::claude-opus-4", strongGroups);
    expect(escalated.escalationModel).toEqual({ provider: "anthropic-cloud", modelId: "claude-opus-4" });
    expect(renderFields({ value: escalated, availableGroups: strongGroups })).toContain("claude-opus-4");
    expect(renderFields({ value: escalated, availableGroups: [] })).toContain("claude-opus-4");
    expect(applyEscalationModelChange(escalated, "__disabled__", strongGroups).escalationModel).toBeUndefined();
  });
});
