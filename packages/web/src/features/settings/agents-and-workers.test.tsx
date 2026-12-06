import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  defaultRolePresets, deriveConnectedExternalClients, type EnvNodeDescriptor,
  type ExternalAgentScanCandidate, type ExternalAgentScanResult,
  type ExternalClientConnection, type RolePreset,
} from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { AgentsModule } from "./agents-module";
import { AgentPresetFields, applyEscalationModelChange, applyExternalModelChange } from "./agent-preset-fields";
import { ExternalClientsList, ExternalClientsModule } from "./external-agents-list";
import {
  ExternalAgentConnectCard, formatMissingExternalAgentLabels,
  parseAcpArgsInput, partitionExternalAgentScan,
} from "./external-agent-connect-card";
import { getSettingsAssistantShortcuts } from "./settings-assistant-actions";
import { advanceSettingsAssistantPageScope } from "./settings-assistant-page-scope";
import { SETTINGS_MODULES, toProviderModelItem, type ProviderModelGroup } from "./settings-helpers";
import {
  commitRoleMutation, rebaseRoleDrafts, roleMutationValue, switchRoleEngine, type RoleMutation,
} from "./worker-role-settings";
import { WorkersModule } from "./workers-module";

const dev = (id: string, name: string, online = true) => ({ id, name, online }) as EnvNodeDescriptor;
const device = dev("mac", "开发电脑"), macbook = dev("macbook", "Macbook"), macMini = dev("local", "MacMini");
const has = (html: string, ...items: string[]) => { for (const s of items) expect(html).toContain(s); };
const lacks = (html: string, ...items: string[]) => { for (const s of items) expect(html).not.toContain(s); };
const mkRole = (id: string, label: string, extra: Partial<RolePreset> = {}): RolePreset =>
  ({ id, label, whenToUse: "负责任务", prompt: "执行任务。", enabled: true, ...extra });
const mkScan = (
  devices: ExternalAgentScanResult["devices"], candidates: ExternalAgentScanCandidate[],
): ExternalAgentScanResult => ({ scannedAt: 1, devices, candidates });
const cand = (
  kind: ExternalAgentScanCandidate["kind"], label: string, d: { id: string; name: string },
  extra: Partial<ExternalAgentScanCandidate> = {},
): ExternalAgentScanCandidate =>
  ({ kind, label, status: "supported", envId: d.id, envName: d.name, online: true, installed: true, alreadyConnected: false, ...extra });

const codexExt = { kind: "codex" as const, envId: "mac", version: "1.0", verifiedAt: 123 };
const external = mkRole("codex-architect", "Codex 架构师", {
  modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast", externalClientId: "codex:mac", external: codexExt,
});
const codexClient: ExternalClientConnection = {
  id: "codex:mac", kind: "codex", envId: "mac", version: "1.0", verifiedAt: 123, updatedAt: 123,
  models: [
    {
      id: "astra", name: "Astra", efforts: ["low", "medium", "high"], isDefault: true,
      serviceTiers: [{ id: "fast", name: "Fast" }, { id: "ultrafast", name: "Ultra Fast" }],
    },
    { id: "sol", name: "Sol", efforts: ["low", "medium"] },
  ],
};
const settingsFix = (over: Parameters<typeof makeSettings>[0] = {}) => makeSettings({
  ...over,
  blocks: {
    roles: { revision: 1, value: defaultRolePresets() },
    model: { value: { ...makeSettings().blocks.model.value, gatewayDisabled: true } },
    ...over.blocks,
  },
});
const renderCard = (
  mode: "client" | "personal",
  over: Partial<{ initialScan: ExternalAgentScanResult; envs: EnvNodeDescriptor[]; currentDeviceId: string }> = {},
) => renderToStaticMarkup(
  <ExternalAgentConnectCard
    mode={mode} clientId="tab-1" connected envs={over.envs ?? [device]}
    currentDeviceId={over.currentDeviceId} initialScan={over.initialScan} onClose={vi.fn()}
  />,
);
const renderList = (
  clients: ExternalClientConnection[], roles: Record<string, RolePreset> = {},
  envs?: EnvNodeDescriptor[], actions = false,
) => renderToStaticMarkup(
  <ExternalClientsList
    clients={clients} roles={roles} envs={envs}
    onRefreshClient={actions ? vi.fn() : undefined}
    onVerifyClient={actions ? vi.fn() : undefined}
    onRemoveClient={actions ? vi.fn() : undefined}
  />,
);

describe("external agents and connect cards", () => {
  it.each([true, false])("scopes assistant shortcuts and advances scope (%s)", (hasModel) => {
    expect(getSettingsAssistantShortcuts("workers", hasModel, "dark")).toEqual([
      { id: "connect-agent-client", label: "连接 Agent 客户端", kind: "agent", action: "client" },
      { id: "connect-personal-agent", label: "连接 Personal Agent", kind: "agent", action: "personal" },
    ]);
    for (const page of ["models", "appearance", "connections", "capabilities"] as const) {
      expect(getSettingsAssistantShortcuts(page, hasModel, "dark").some((i) => i.kind === "agent")).toBe(false);
    }
    const cur = { active: true, module: "workers" as const, generation: 20 };
    expect(advanceSettingsAssistantPageScope(cur, true, "workers")).toBe(cur);
    const closed = advanceSettingsAssistantPageScope(cur, false, "workers");
    const reopened = advanceSettingsAssistantPageScope(closed, true, "workers");
    expect([
      closed.generation, reopened.generation,
      advanceSettingsAssistantPageScope(reopened, true, "models").generation,
    ]).toEqual([21, 22, 23]);
  });

  it("renders AgentsModule, scanned candidates, login hints, device priority, Grok chip, and hides placeholders", () => {
    const mod = renderToStaticMarkup(
      <AgentsModule settings={settingsFix({ externalClients: { [codexClient.id]: codexClient } })} envs={[device]} onSettingsUpdated={vi.fn()} />,
    );
    has(mod, "智能体", "第三方 Agent", "运行设置", "Codex @ 开发电脑");

    const d1 = { id: "mac", name: "MacMini", online: true }, d2 = { id: "book", name: "Macbook", online: true };
    const scan = mkScan([d1, d2], [
      cand("codex", "Codex", d1, { version: "0.9.1" }),
      cand("claude-code", "Claude Code", d2, { version: "1.2.0" }),
      cand("antigravity", "Antigravity", d1, {
        alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: true, version: "2.0.0",
      }),
      cand("dsh", "DeepSeek Harness", d1, { installed: false }),
    ]);
    const part = partitionExternalAgentScan(scan);
    expect([part.multiDevice, part.connectable.map((i) => i.kind), part.missingLabels])
      .toEqual([true, ["codex", "claude-code"], ["DeepSeek Harness"]]);
    has(
      renderCard("client", { initialScan: scan }),
      "连接 Agent 客户端", "Codex", "MacMini · 0.9.1", "Claude Code", "Macbook · 1.2.0",
      "Antigravity", "已连接", "全部连接（2）", "未检测到：", "DeepSeek Harness",
    );

    const personal = renderCard("personal");
    has(personal, "连接 Personal Agent", "Grok Bot", "实验", "本机调试地址", "Bot 名称", "检查并保存");
    lacks(personal, "ChatGPT Dots", "Meta Muse", "暂未开放");

    const authScan = mkScan([d1], [
      cand("claude-code", "Claude Code", d1, { authenticated: false, version: "2.1.0" }),
      cand("antigravity", "Antigravity", d1, {
        authenticated: null, alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: false, version: "1.5.5",
      }),
    ]);
    expect(partitionExternalAgentScan(authScan).connectable.map((c) => c.kind)).toEqual(["antigravity"]);
    has(renderCard("client", { initialScan: authScan }), "未登录", "claude auth login", "验证并启用", "手动指定客户端路径");

    const prioScan = mkScan([macMini, macbook], [
      cand("codex", "Codex", macMini, { version: "0.171.0" }),
      cand("grok", "Grok Build", macbook, { authenticated: false, version: "1.0.92" }),
      ...(["cursor", "opencode", "gemini-cli", "kiro"] as const).map((k, i) =>
        cand(k, ["Cursor Agent", "OpenCode", "Gemini CLI", "Kiro CLI"][i]!, macbook, { installed: false }),
      ),
    ]);
    const prio = partitionExternalAgentScan(prioScan, "macbook");
    expect([prio.onlineDevices.map((i) => i.id), prio.installed.map((i) => i.kind)])
      .toEqual([["macbook", "local"], ["grok", "codex"]]);
    expect(formatMissingExternalAgentLabels(prio.missingLabels, (zh) => zh))
      .toBe("Cursor Agent · OpenCode · Gemini CLI 等 4 项");
    has(renderCard("client", { currentDeviceId: "macbook", envs: [macMini, macbook], initialScan: prioScan }), "grok login", "等 4 项");

    const pScan = mkScan([macbook], [
      cand("grok-bot", "Grok Bot", macbook, { status: "experimental", installed: false, desktopAppInstalled: true, version: "1.1.0" }),
    ]);
    has(renderCard("personal", { currentDeviceId: "macbook", envs: [macbook], initialScan: pScan }), "已安装 1.1.0");

    const kimi = mkRole("kimi-code", "Kimi Code", {
      externalClientId: "acp:macbook:kimi-code",
      external: { kind: "acp", envId: "macbook", agentRef: "kimi-code", executable: "/usr/local/bin/kimi-code", acpArgs: ["acp"], verifiedAt: 10 },
    });
    const derived = deriveConnectedExternalClients({ [kimi.id]: kimi });
    expect(derived[0]).toMatchObject({ id: "acp:macbook:kimi-code", label: "Kimi Code", acpArgs: ["acp"] });
    has(renderList(derived, { [kimi.id]: kimi }, [macbook]), "Kimi Code @ Macbook");
    expect(parseAcpArgsInput('acp --profile "my profile" --fast')).toEqual(["acp", "--profile", "my profile", "--fast"]);
  });

  it("renders ExternalClientsList/Module summaries and all client statuses", () => {
    const tester = mkRole("codex-tester", "Codex 测试员", { externalClientId: "codex:mac", external: codexExt });
    has(
      renderList([codexClient], { ...defaultRolePresets(), [external.id]: external, [tester.id]: tester }, [device], true),
      "Codex @ 开发电脑", "已连接", "刷新模型", "2 个模型", "2 个智能体使用", 'aria-label="Codex @ 开发电脑连接操作"',
    );
    has(renderList([], defaultRolePresets()), "暂无已连接的第三方 Agent");
    has(renderList([{ ...codexClient, verifiedAt: undefined }], {}, [device], true), "验证连接");
    has(renderToStaticMarkup(<ExternalClientsModule settings={settingsFix()} envs={[device]} onSettingsUpdated={vi.fn()} />), "第三方 Agent", "连接客户端");

    for (const [client, envs, status] of [
      [{ ...codexClient, verifiedAt: undefined }, undefined, "待验证"],
      [codexClient, [dev("mac", "开发电脑", false)], "设备离线"],
      [{ ...codexClient, id: "grok-bot:mac", kind: "grok-bot" as const, experimental: true, verifiedAt: undefined }, undefined, "实验"],
      [{ ...codexClient, id: "dots:mac", kind: "dots" as const, verifiedAt: undefined }, undefined, "待支持"],
      [{ ...codexClient, id: "muse:mac", kind: "muse" as const, verifiedAt: undefined }, undefined, "待支持"],
    ] as const) {
      has(renderList([client], {}, envs ? [...envs] : undefined), status);
    }
  });
});

describe("WorkersModule, AgentPresetFields, and role mutations", () => {
  const defaultModel = {
    ...makeSettings().blocks.model.value,
    defaultProvider: "api-demo", defaultModel: "demo-model", thinkingLevel: "careful",
  };
  const groups: ProviderModelGroup[] = [{
    providerId: "api-demo", label: "Demo",
    models: [toProviderModelItem({ id: "demo-model", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] })],
  }];
  const agent = mkRole("analyst", "数据分析师", {
    readOnly: true, allowSubagents: true,
    whenToUse: "核实统计分析与数据质量。", prompt: "先核实数据来源，再完成分析。", thinkingLevel: "auto",
  });
  const renderFields = (
    over: Partial<{ value: RolePreset; groups: ProviderModelGroup[]; isCreating: boolean; isDisabled: boolean; externalClient: ExternalClientConnection }> = {},
  ) => renderToStaticMarkup(
    <AgentPresetFields
      value={over.value ?? agent} onChange={() => {}} groups={over.groups ?? groups}
      defaultModel={defaultModel} externalClient={over.externalClient}
      isCreating={over.isCreating} isDisabled={over.isDisabled}
    />,
  );

  it("renders unified workers, built-in fields, char counters, disabled state, and single nav entry", () => {
    const base = defaultRolePresets();
    const arch: RolePreset = {
      ...base.architect!, modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast",
      externalClientId: codexClient.id, external: codexExt,
    };
    const workers = renderToStaticMarkup(
      <WorkersModule
        settings={settingsFix({ blocks: { roles: { revision: 2, value: { ...base, architect: arch } } }, externalClients: { [codexClient.id]: codexClient } })}
        envs={[device]} onSettingsUpdated={vi.fn()}
      />,
    );
    has(workers, "架构师", "Codex @ 开发电脑 · astra · 高 · Ultra Fast");
    lacks(workers, "外部客户端");

    const edit = renderFields(), create = renderFields({ isCreating: true });
    for (const html of [edit, create]) {
      has(
        html, "智能体名称", "只读模式", "允许子智能体", "智能体模型", "默认思考强度",
        "遇卡升级模型", "负责任务", "智能体系统提示词", agent.label, agent.whenToUse, agent.prompt, "kulo-form-field",
      );
      expect(html.match(/role="switch"/g)).toHaveLength(2);
      expect(html.match(/aria-haspopup="listbox"/g)).toHaveLength(3);
      lacks(html, "kulo-settings-list", "kulo-settings-row", 'role="radio');
    }
    has(create, "智能体标识");
    lacks(edit, "智能体标识");
    has(renderFields({ value: { ...agent, thinkingLevel: "auto" } }), "自动");
    has(renderFields({ value: { ...agent, thinkingLevel: "careful" } }), "仔细思考");
    has(renderFields({ value: { ...agent, provider: "api-missing", modelId: "saved-model", thinkingLevel: "saved-effort" }, groups: [] }), "saved-model", "saved-effort");

    const countHtml = renderFields({ value: { ...agent, whenToUse: "中文😀", prompt: "测试代码🚀完成" } });
    expect(countHtml).toMatch(/3\s*字/);
    expect(countHtml).toMatch(/7\s*字/);
    const tas = countHtml.match(/<textarea\b[^>]*>/g) ?? [];
    expect(tas).toHaveLength(2);
    for (const ta of tas) expect(ta).not.toMatch(/maxlength=/i);
    expect(renderFields({ isDisabled: true }).match(/<fieldset\b[^>]*disabled=""/g)).toHaveLength(3);

    const titles: string[] = SETTINGS_MODULES.map((m) => m.title);
    expect(titles.filter((t) => t === "智能体")).toHaveLength(1);
    expect(titles).not.toContain("并发与运行");
    expect(titles).not.toContain("Worker 配置");
  });

  it("switches engines, hides unsupported external efforts, and updates auto-escalation", () => {
    const toExt = switchRoleEngine(defaultRolePresets().coder!, codexClient);
    expect(toExt).toMatchObject({ externalClientId: codexClient.id, external: { kind: "codex" } });
    expect([toExt.provider, toExt.modelId]).toEqual([undefined, undefined]);
    const back = switchRoleEngine({ ...toExt, modelId: "astra", serviceTier: "fast" }, undefined);
    expect([back.thinkingLevel, back.external, back.externalClientId, back.modelId, back.serviceTier])
      .toEqual(["auto", undefined, undefined, undefined, undefined]);

    const agy: ExternalClientConnection = {
      id: "antigravity:local", kind: "antigravity", envId: "local", verifiedAt: 100, updatedAt: 100,
      models: [
        { id: "claude-opus", name: "Claude Opus", efforts: ["low", "medium", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "orchestrator-neon", name: "Orchestrator (Neon)", effortCapability: "unsupported" },
      ],
    };
    const agyRole: RolePreset = {
      ...agent, id: "agy-worker", externalClientId: agy.id,
      external: { kind: "antigravity", envId: "local", verifiedAt: 100 }, modelId: "claude-opus", thinkingLevel: "xhigh",
    };
    has(renderFields({ value: agyRole, externalClient: agy }), "默认思考强度");
    const switched = applyExternalModelChange(agyRole, "orchestrator-neon", agy.models, "antigravity");
    expect(switched).toMatchObject({ modelId: "orchestrator-neon", thinkingLevel: "auto" });
    lacks(renderFields({ value: switched, externalClient: agy }), "默认思考强度");
    const narrow = applyExternalModelChange(agyRole, "flash", [{ id: "flash", name: "Flash", efforts: ["low", "medium"], effortCapability: "supported" }], "antigravity");
    expect(narrow.thinkingLevel).toBe("auto");
    const unknown = renderFields({ value: { ...agyRole, modelId: undefined, thinkingLevel: "xhigh" }, externalClient: { ...agy, models: [] } });
    has(unknown, "默认思考强度");
    lacks(unknown, "遇卡升级模型");

    const strong: ProviderModelGroup[] = [
      ...groups,
      { providerId: "anthropic-cloud", label: "Anthropic", models: [toProviderModelItem({ id: "claude-opus-4", reasoning: true })] },
    ];
    const esc = applyEscalationModelChange(agent, "anthropic-cloud::claude-opus-4", strong);
    expect(esc.escalationModel).toEqual({ provider: "anthropic-cloud", modelId: "claude-opus-4" });
    has(renderFields({ value: esc, groups: strong }), "claude-opus-4");
    has(renderFields({ value: esc, groups: [] }), "claude-opus-4");
    expect(applyEscalationModelChange(esc, "__disabled__", strong).escalationModel).toBeUndefined();
  });

  it("commits role mutations, rebases drafts, and rejects invalid/failing mutations", async () => {
    const analyst = mkRole("analyst", "分析师", { provider: "api-demo", modelId: "saved-model", thinkingLevel: "high" });
    const writer = mkRole("writer", "写作者");
    const extRole = mkRole("codex-mac", "Mac 开发者", { external: codexExt, dispatchPolicy: { defaultFor: ["coding"], projectIds: ["kulo"] } });
    const saved = { analyst, writer, [extRole.id]: extRole };
    const internalOnly = (r: Record<string, RolePreset>) =>
      Object.fromEntries(Object.entries(r).filter(([, v]) => !v.external && !v.externalClientId));
    const echoSave = () => vi.fn(async (rev: number, value: Record<string, RolePreset>) =>
      makeSettings({ globalRevision: rev + 1, blocks: { roles: { revision: rev + 1, value } } }));
    const runMut = (mut: RoleMutation, save = echoSave(), value: Record<string, RolePreset> = saved) =>
      commitRoleMutation({ revision: 8, value }, mut, save);

    const prev = internalOnly(saved);
    const draft = {
      ...prev,
      analyst: { ...analyst, prompt: "本地未保存提示词。", modelId: "draft-model", readOnly: true },
      writer: { ...writer, label: "本地未保存名称" },
    };
    const save = echoSave();
    const res = await runMut({ kind: "enabled", id: analyst.id, enabled: false }, save);
    expect(save.mock.calls[0]![1]).toMatchObject({ analyst: { enabled: false, prompt: analyst.prompt }, writer, [extRole.id]: extRole });
    expect(saved.analyst.enabled).toBe(true);
    const incoming = internalOnly(res.blocks.roles.value);
    expect(rebaseRoleDrafts(prev, draft, incoming)).toEqual({ ...draft, analyst: { ...draft.analyst, enabled: false } });
    expect(rebaseRoleDrafts(prev, prev, incoming)).toEqual(incoming);

    const created = { ...writer, id: "editor", label: "编辑者" };
    const createdIn = internalOnly((await runMut({ kind: "create", role: created })).blocks.roles.value);
    expect(rebaseRoleDrafts(prev, draft, createdIn)).toMatchObject({ editor: created, analyst: { prompt: "本地未保存提示词。" } });
    const delIn = internalOnly((await runMut({ kind: "delete", id: analyst.id })).blocks.roles.value);
    expect(rebaseRoleDrafts(prev, { analyst, writer: draft.writer }, delIn)).toEqual({ writer: draft.writer });

    const restored = roleMutationValue(
      { ...saved, architect: { ...defaultRolePresets().architect!, externalClientId: "codex:mac", external: codexExt } },
      { kind: "restore" },
    );
    expect([internalOnly(restored), restored.architect?.external, restored[extRole.id], restored.analyst])
      .toEqual([defaultRolePresets(), undefined, extRole, undefined]);

    const rebased = rebaseRoleDrafts(
      { analyst, writer },
      { analyst: { ...analyst, provider: undefined, prompt: "本地提示词" }, writer },
      { analyst: { ...analyst, enabled: false, thinkingLevel: "medium" }, writer },
    );
    expect(rebased.analyst).toEqual({ ...analyst, enabled: false, thinkingLevel: "medium", provider: undefined, prompt: "本地提示词" });

    for (const err of [new Error("network unavailable"), Object.assign(new Error("revision conflict"), { status: 409 })]) {
      await expect(runMut({ kind: "enabled", id: analyst.id, enabled: false }, vi.fn().mockRejectedValue(err))).rejects.toBe(err);
    }
    const rejectSave = vi.fn();
    const lastEnabled = { ...saved, writer: { ...writer, enabled: false }, [extRole.id]: { ...extRole, enabled: false } };
    for (const [mut, src] of [
      [{ kind: "create", role: { ...writer, id: analyst.id } }, saved],
      [{ kind: "create", role: { ...writer, id: extRole.id } }, saved],
      [{ kind: "enabled", id: analyst.id, enabled: false }, lastEnabled],
      [{ kind: "delete", id: analyst.id }, lastEnabled],
      [{ kind: "enabled", id: "missing", enabled: true }, saved],
    ] as [RoleMutation, Record<string, RolePreset>][]) {
      await expect(runMut(mut, rejectSave, src)).rejects.toThrow();
    }
    expect(rejectSave).not.toHaveBeenCalled();
  });
});
