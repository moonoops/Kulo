import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRolePresets, deriveConnectedExternalClients, type BuiltinMemoryStateView, type EnvNodeDescriptor,
  type ExternalAgentScanCandidate, type ExternalAgentScanResult, type ExternalClientConnection, type KuloSettingsView,
  type MemoryServiceJob, type MemoryServiceSecretInput, type MemoryServiceSnapshot, type ProviderCatalogItem,
  type RolePreset, } from "@kulo/protocol";
import { asyncNoop, makeProvider, makeProviderModel, makeSettings, noop } from "../../../test/helpers/fixtures";
import { expectContains, expectLacks, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import { kuloRest } from "../../kulo-api";
import { AgentPresetFields, applyEscalationModelChange, applyExternalModelChange } from "./agent-preset-fields";
import { AgentsModule } from "./agents-module";
import { BuiltinMemorySection } from "./builtin-memory-section";
import { ExternalAgentConnectCard, formatMissingExternalAgentLabels, parseAcpArgsInput, partitionExternalAgentScan,
} from "./external-agent-connect-card";
import { ExternalClientsList, ExternalClientsModule } from "./external-agents-list";
import { IdentityModule } from "./identity-module";
import { MemoryServiceForm, MemoryServiceJobCard, createMemoryServiceRequest, decideMemoryServiceJob,
  initialMemoryServiceDraft, submitMemoryServiceSecret, visibleMemoryDialogueJobs, type MemoryServiceDraft,
} from "./memory-service-dialogue";
import { buildMemoryModelsPayload, buildMemoryServicePrefillPrompt, initialMemoryModelsDraft, isMemoryDialogueOperation,
  kuloMemoryConnections, requestMemoryAssistantPrefill, takeMemoryAssistantPrefill, } from "./memory-service-models";
import { MemoryConnectionForm, MemoryServicePanel, acknowledgeMemoryEnabled, createMemoryConnectionRequest,
  memoryConnectionDirty, memoryConnectionEditor, reconcileMemoryConnection, setSavedMemoryEnabled,
  setSavedMemoryKnowledgeGuidance, } from "./memory-service-panel";
import { RelationshipUpdateControls, type PersonalityControls } from "./personality-controls";
import { advanceSettingsAssistantPageScope, getSettingsAssistantShortcuts } from "./settings-assistant-actions";
import { SETTINGS_MODULES, toProviderModelItem, type ProviderModelGroup } from "./settings-helpers";
import { commitRoleMutation, rebaseRoleDrafts, roleMutationValue, switchRoleEngine, type RoleMutation} from "./worker-role-settings";
import { WorkersModule } from "./workers-module";

afterEach(() => vi.restoreAllMocks());

describe("external agents, connect cards, workers, and role mutations", () => {
  const dev = (id: string, name: string, online = true) => ({ id, name, online }) as EnvNodeDescriptor;
  const device = dev("mac", "开发电脑");
  const macbook = dev("macbook", "Macbook");
  const macMini = dev("local", "MacMini");
  const mkRole = (id: string, label: string, extra: Partial<RolePreset> = {}): RolePreset => ({
    id, label, whenToUse: "负责任务", prompt: "执行任务。", enabled: true, ...extra,
  });
  const mkScan = (devices: ExternalAgentScanResult["devices"], candidates: ExternalAgentScanCandidate[],
  ): ExternalAgentScanResult => ({ scannedAt: 1, devices, candidates });
  const cand = (kind: ExternalAgentScanCandidate["kind"], label: string, d: { id: string; name: string },
    extra: Partial<ExternalAgentScanCandidate> = {},): ExternalAgentScanCandidate => ({
    kind, label, status: "supported", envId: d.id, envName: d.name,
    online: true, installed: true, alreadyConnected: false, ...extra,
  });

  const codexExt = { kind: "codex" as const, envId: "mac", version: "1.0", verifiedAt: 123 };
  const external = mkRole("codex-architect", "Codex 架构师", {
    modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast", externalClientId: "codex:mac", external: codexExt,
  });
  const codexClient: ExternalClientConnection = {
    id: "codex:mac", kind: "codex", envId: "mac", version: "1.0", verifiedAt: 123, updatedAt: 123, models: [{
        id: "astra", name: "Astra", efforts: ["low", "medium", "high"], isDefault: true,
        serviceTiers: [{ id: "fast", name: "Fast" }, { id: "ultrafast", name: "Ultra Fast" }], },
      { id: "sol", name: "Sol", efforts: ["low", "medium"] },],
  };
  const settingsFix = (over: Parameters<typeof makeSettings>[0] = {}) => makeSettings({ ...over, blocks: {
        roles: { revision: 1, value: defaultRolePresets() },
        model: { value: { ...makeSettings().blocks.model.value, gatewayDisabled: true } }, ...over.blocks, }, });
  const renderCard = (mode: "client" | "personal",
    over: Partial<{ initialScan: ExternalAgentScanResult; envs: EnvNodeDescriptor[]; currentDeviceId: string }> = {},) =>
    ssr(<ExternalAgentConnectCard mode={mode} clientId="tab-1" connected envs={over.envs ?? [device]}
        currentDeviceId={over.currentDeviceId} initialScan={over.initialScan} onClose={vi.fn()} />,);
  const renderList = (clients: ExternalClientConnection[], roles: Record<string, RolePreset> = {},
    envs?: EnvNodeDescriptor[], actions = false,) => ssr(<ExternalClientsList clients={clients} roles={roles} envs={envs}
        onRefreshClient={actions ? vi.fn() : undefined} onVerifyClient={actions ? vi.fn() : undefined}
        onRemoveClient={actions ? vi.fn() : undefined} />,);

  it.each([true, false])("scopes assistant shortcuts and advances scope (%s)", (hasModel) => {
    expect(getSettingsAssistantShortcuts("workers", hasModel, "dark")).toEqual([
      { id: "connect-agent-client", label: "连接 Agent 客户端", kind: "agent", action: "client" },
      { id: "connect-personal-agent", label: "连接 Personal Agent", kind: "agent", action: "personal" },]);
    for (const page of ["models", "appearance", "connections", "capabilities"] as const) {
      expect(getSettingsAssistantShortcuts(page, hasModel, "dark").some((i) => i.kind === "agent")).toBe(false);
    }
    const cur = { active: true, module: "workers" as const, generation: 20 };
    expect(advanceSettingsAssistantPageScope(cur, true, "workers")).toBe(cur);
    const closed = advanceSettingsAssistantPageScope(cur, false, "workers");
    const reopened = advanceSettingsAssistantPageScope(closed, true, "workers");
    expect([closed.generation, reopened.generation, advanceSettingsAssistantPageScope(reopened, true, "models").generation]).toEqual([21, 22, 23]);
  });

  it("renders AgentsModule, scanned candidates, login hints, device priority, Grok chip, and hides placeholders", () => {
    const mod = ssr(<AgentsModule settings={settingsFix({ externalClients: { [codexClient.id]: codexClient } })}
        envs={[device]} onSettingsUpdated={vi.fn()} />,);
    expectContains(mod, "智能体", "第三方 Agent", "运行设置", "Codex @ 开发电脑");

    const [d1, d2] = [{ id: "mac", name: "MacMini", online: true }, { id: "book", name: "Macbook", online: true }];
    const scan = mkScan([d1, d2], [cand("codex", "Codex", d1, { version: "0.9.1" }),
      cand("claude-code", "Claude Code", d2, { version: "1.2.0" }), cand("antigravity", "Antigravity", d1, {
        alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: true, version: "2.0.0", }),
      cand("dsh", "DeepSeek Harness", d1, { installed: false }),]);
    const part = partitionExternalAgentScan(scan);
    expect([part.multiDevice, part.connectable.map((i) => i.kind), part.missingLabels])
      .toEqual([true, ["codex", "claude-code"], ["DeepSeek Harness"]]);
    expectContains(renderCard("client", { initialScan: scan }),
      "连接 Agent 客户端", "Codex", "MacMini · 0.9.1", "Claude Code", "Macbook · 1.2.0",
      "Antigravity", "已连接", "全部连接（2）", "未检测到：", "DeepSeek Harness",);

    const personal = renderCard("personal");
    expectContains(personal, "连接 Personal Agent", "Grok Bot", "实验", "本机调试地址", "Bot 名称", "检查并保存");
    expectLacks(personal, "ChatGPT Dots", "Meta Muse", "暂未开放");

    const authScan = mkScan([d1], [cand("claude-code", "Claude Code", d1, { authenticated: false, version: "2.1.0" }),
      cand("antigravity", "Antigravity", d1, {
        authenticated: null, alreadyConnected: true, connectedClientId: "antigravity:mac",
        connectedVerified: false, version: "1.5.5", }),]);
    expect(partitionExternalAgentScan(authScan).connectable.map((c) => c.kind)).toEqual(["antigravity"]);
    expectContains(renderCard("client", { initialScan: authScan }), "未登录", "claude auth login", "验证并启用", "手动指定客户端路径");

    const prioScan = mkScan([macMini, macbook], [cand("codex", "Codex", macMini, { version: "0.171.0" }),
      cand("grok", "Grok Build", macbook, { authenticated: false, version: "1.0.92" }),
      ...(["cursor", "opencode", "gemini-cli", "kiro"] as const).map((k, i) =>
        cand(k, ["Cursor Agent", "OpenCode", "Gemini CLI", "Kiro CLI"][i]!, macbook, { installed: false }),),]);
    const prio = partitionExternalAgentScan(prioScan, "macbook");
    expect([prio.onlineDevices.map((i) => i.id), prio.installed.map((i) => i.kind)]) .toEqual([["macbook", "local"], ["grok", "codex"]]);
    expect(formatMissingExternalAgentLabels(prio.missingLabels, (zh) => zh)) .toBe("Cursor Agent · OpenCode · Gemini CLI 等 4 项");
    expectContains(renderCard("client", { currentDeviceId: "macbook", envs: [macMini, macbook], initialScan: prioScan }),
      "grok login", "等 4 项",);

    const pScan = mkScan([macbook], [
      cand("grok-bot", "Grok Bot", macbook, { status: "experimental", installed: false, desktopAppInstalled: true, version: "1.1.0" }),
    ]);
    expectContains(renderCard("personal", { currentDeviceId: "macbook", envs: [macbook], initialScan: pScan }), "已安装 1.1.0");

    const kimi = mkRole("kimi-code", "Kimi Code", { externalClientId: "acp:macbook:kimi-code", external: {
        kind: "acp", envId: "macbook", agentRef: "kimi-code",
        executable: "/usr/local/bin/kimi-code", acpArgs: ["acp"], verifiedAt: 10, },
    });
    const derived = deriveConnectedExternalClients({ [kimi.id]: kimi });
    expect(derived[0]).toMatchObject({ id: "acp:macbook:kimi-code", label: "Kimi Code", acpArgs: ["acp"] });
    expectContains(renderList(derived, { [kimi.id]: kimi }, [macbook]), "Kimi Code @ Macbook");
    expect(parseAcpArgsInput('acp --profile "my profile" --fast')).toEqual(["acp", "--profile", "my profile", "--fast"]);
  });

  it("renders ExternalClientsList/Module summaries and all client statuses", () => {
    const tester = mkRole("codex-tester", "Codex 测试员", { externalClientId: "codex:mac", external: codexExt });
    expectContains(
      renderList([codexClient], { ...defaultRolePresets(), [external.id]: external, [tester.id]: tester }, [device], true),
      "Codex @ 开发电脑", "已连接", "刷新模型", "2 个模型", "2 个智能体使用", 'aria-label="Codex @ 开发电脑连接操作"',);
    expectContains(renderList([], defaultRolePresets()), "暂无已连接的第三方 Agent");
    expectContains(renderList([{ ...codexClient, verifiedAt: undefined }], {}, [device], true), "验证连接");
    expectContains(ssr(<ExternalClientsModule settings={settingsFix()} envs={[device]} onSettingsUpdated={vi.fn()} />),
      "第三方 Agent", "连接客户端",);

    for (const [client, envs, status] of [[{ ...codexClient, verifiedAt: undefined }, undefined, "待验证"],
      [codexClient, [dev("mac", "开发电脑", false)], "设备离线"],
      [{ ...codexClient, id: "grok-bot:mac", kind: "grok-bot" as const, experimental: true, verifiedAt: undefined }, undefined, "实验"],
      [{ ...codexClient, id: "dots:mac", kind: "dots" as const, verifiedAt: undefined }, undefined, "待支持"],
      [{ ...codexClient, id: "muse:mac", kind: "muse" as const, verifiedAt: undefined }, undefined, "待支持"],] as const) {
      expectContains(renderList([client], {}, envs ? [...envs] : undefined), status);
    }
  });

  const defaultModel = { ...makeSettings().blocks.model.value, defaultProvider: "api-demo", defaultModel: "demo-model",
    thinkingLevel: "careful",
  };
  const groups: ProviderModelGroup[] = [{ providerId: "api-demo", label: "Demo",
    models: [toProviderModelItem({ id: "demo-model", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] })],
  }];
  const agent = mkRole("analyst", "数据分析师", { readOnly: true, allowSubagents: true, whenToUse: "核实统计分析与数据质量。",
    prompt: "先核实数据来源，再完成分析。", thinkingLevel: "auto",
  });
  const renderFields = (over: Partial<{
      value: RolePreset;
      groups: ProviderModelGroup[];
      isCreating: boolean;
      isDisabled: boolean;
      externalClient: ExternalClientConnection;
    }> = {},) => ssr(<AgentPresetFields value={over.value ?? agent} onChange={noop} groups={over.groups ?? groups}
        defaultModel={defaultModel} externalClient={over.externalClient} isCreating={over.isCreating}
        isDisabled={over.isDisabled} />,);

  it("renders unified workers, built-in fields, char counters, disabled state, and single nav entry", () => {
    const base = defaultRolePresets();
    const arch: RolePreset = { ...base.architect!, modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast",
      externalClientId: codexClient.id, external: codexExt,
    };
    const workers = ssr(<WorkersModule settings={settingsFix({
          blocks: { roles: { revision: 2, value: { ...base, architect: arch } } },
          externalClients: { [codexClient.id]: codexClient }, })} envs={[device]} onSettingsUpdated={vi.fn()} />,);
    expectContains(workers, "架构师", "Codex @ 开发电脑 · astra · 高 · Ultra Fast");
    expectLacks(workers, "外部客户端");

    const [edit, create] = [renderFields(), renderFields({ isCreating: true })];
    for (const html of [edit, create]) {
      expectContains(html, "智能体名称", "只读模式", "允许子智能体", "智能体模型", "默认思考强度",
        "遇卡升级模型", "负责任务", "智能体系统提示词", agent.label, agent.whenToUse, agent.prompt, "kulo-form-field",);
      expect(html.match(/role="switch"/g)).toHaveLength(2);
      expect(html.match(/aria-haspopup="listbox"/g)).toHaveLength(3);
      expectLacks(html, "kulo-settings-list", "kulo-settings-row", 'role="radio');
    }
    expectContains(create, "智能体标识");
    expectLacks(edit, "智能体标识");
    expectContains(renderFields({ value: { ...agent, thinkingLevel: "auto" } }), "自动");
    expectContains(renderFields({ value: { ...agent, thinkingLevel: "careful" } }), "仔细思考");
    expectContains(
      renderFields({ value: { ...agent, provider: "api-missing", modelId: "saved-model", thinkingLevel: "saved-effort" }, groups: [] }),
      "saved-model", "saved-effort",);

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
      id: "antigravity:local", kind: "antigravity", envId: "local", verifiedAt: 100, updatedAt: 100, models: [
        { id: "claude-opus", name: "Claude Opus", efforts: ["low", "medium", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "orchestrator-neon", name: "Orchestrator (Neon)", effortCapability: "unsupported" },],
    };
    const agyRole: RolePreset = { ...agent, id: "agy-worker", externalClientId: agy.id,
      external: { kind: "antigravity", envId: "local", verifiedAt: 100 }, modelId: "claude-opus", thinkingLevel: "xhigh", };
    expectContains(renderFields({ value: agyRole, externalClient: agy }), "默认思考强度");
    const switched = applyExternalModelChange(agyRole, "orchestrator-neon", agy.models, "antigravity");
    expect(switched).toMatchObject({ modelId: "orchestrator-neon", thinkingLevel: "auto" });
    expectLacks(renderFields({ value: switched, externalClient: agy }), "默认思考强度");
    const narrow = applyExternalModelChange(agyRole, "flash",
      [{ id: "flash", name: "Flash", efforts: ["low", "medium"], effortCapability: "supported" }], "antigravity",);
    expect(narrow.thinkingLevel).toBe("auto");
    const unknown = renderFields({
      value: { ...agyRole, modelId: undefined, thinkingLevel: "xhigh" },
      externalClient: { ...agy, models: [] },
    });
    expectContains(unknown, "默认思考强度");
    expectLacks(unknown, "遇卡升级模型");

    const strong: ProviderModelGroup[] = [
      ...groups,
      { providerId: "anthropic-cloud", label: "Anthropic", models: [toProviderModelItem({ id: "claude-opus-4", reasoning: true })] },
    ];
    const esc = applyEscalationModelChange(agent, "anthropic-cloud::claude-opus-4", strong);
    expect(esc.escalationModel).toEqual({ provider: "anthropic-cloud", modelId: "claude-opus-4" });
    expectContains(renderFields({ value: esc, groups: strong }), "claude-opus-4");
    expectContains(renderFields({ value: esc, groups: [] }), "claude-opus-4");
    expect(applyEscalationModelChange(esc, "__disabled__", strong).escalationModel).toBeUndefined();
  });

  it("commits role mutations, rebases drafts, and rejects invalid/failing mutations", async () => {
    const analyst = mkRole("analyst", "分析师", { provider: "api-demo", modelId: "saved-model", thinkingLevel: "high" });
    const writer = mkRole("writer", "写作者");
    const extRole = mkRole("codex-mac", "Mac 开发者", { external: codexExt, dispatchPolicy: { defaultFor: ["coding"], projectIds: ["kulo"] }});
    const saved = { analyst, writer, [extRole.id]: extRole };
    const internalOnly = (r: Record<string, RolePreset>) =>
      Object.fromEntries(Object.entries(r).filter(([, v]) => !v.external && !v.externalClientId));
    const echoSave = () =>
      vi.fn(async (rev: number, value: Record<string, RolePreset>) =>
        makeSettings({ globalRevision: rev + 1, blocks: { roles: { revision: rev + 1, value } } }),
      );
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
    expect(rebased.analyst).toEqual({ ...analyst, enabled: false, thinkingLevel: "medium", provider: undefined, prompt: "本地提示词"});

    for (const err of [new Error("network unavailable"), Object.assign(new Error("revision conflict"), { status: 409 })]) {
      await expect(runMut({ kind: "enabled", id: analyst.id, enabled: false }, vi.fn().mockRejectedValue(err))) .rejects.toBe(err);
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

describe("memory service connection, models, and progressive disclosure", () => {
  const baseConn = {
    enabled: false, endpoint: "http://127.0.0.1:8888", endpoints: [] as string[],
    caCertPem: "", routerApiKeyEnv: "", workerApiKeyEnv: "", authFile: "",
    autoAttachTopLevelRouters: false, banks: { private: "kulo-core", shared: "kulo-shared" },
  };
  const memSettings = (
    mem: Partial<KuloSettingsView["blocks"]["memory"]> = {},
    model: Partial<KuloSettingsView["blocks"]["model"]["value"]> = {},
  ) =>
    makeSettings({
      blocks: {
        presentation: { revision: 1, value: { agentName: "Kulo", workbenchName: "Kulo's table" } },
        model: {
          revision: 1,
          hasApiKey: false,
          value: {
            baseUrl: "http://127.0.0.1:9/v1",
            apiMode: "openai-completions",
            defaultModel: "",
            thinkingLevel: "off",
            customProviders: [],
            ...model,
          },
        },
        memory: { revision: 1, hasRouterApiKey: false, hasWorkerApiKey: false, ...mem, value: { ...baseConn, ...mem.value }},
      },
    });
  const settings = memSettings();
  const snapshot: MemoryServiceSnapshot = {
    revision: 3, deviceName: "主脑 Mac", platform: "darwin",
    installed: false, running: false, connection: baseConn, jobs: [], inputs: [],
  };
  const draft: MemoryServiceDraft = {
    operation: "deploy", provider: "openai", model: "configured-model", baseUrl: "https://models.example/v1",
    connectionId: "api-existing", embeddingsProvider: "onnx", embeddingsConnectionId: "",
    embeddingsModel: "intfloat/multilingual-e5-small", embeddingsBaseUrl: "", embeddingsDimensions: "384",
    rerankerProvider: "onnx", rerankerConnectionId: "", rerankerModel: "hindsight-ai/hs-rerank-1",
    rerankerBaseUrl: "", deleteData: false,
  };
  const job: MemoryServiceJob = {
    id: "job-1", clientId: "tab-a", operation: "deploy", status: "awaiting-confirmation",
    stage: "等待确认", title: "部署 Hindsight", changes: ["本机保存记忆"],
    deviceName: "主脑 Mac", createdAt: 1, updatedAt: 1,
    model: { provider: "openai", model: "configured-model" },
  };
  const input: MemoryServiceSecretInput = {
    id: "input-1", jobId: job.id, clientId: "tab-a", field: "modelApiKey",
    label: "理解模型 API Key", status: "pending", expiresAt: Date.now() + 60_000,
  };
  type FormExtras = Pick<
    Parameters<typeof MemoryConnectionForm>[0],
    "pending" | "error" | "enabledError" | "probe" | "connected" | "providers" | "modelsDraft" | "modelsError"
  >;
  const renderConnForm = (
    nextSettings = settings,
    nextSnapshot = snapshot,
    editor = memoryConnectionEditor(nextSettings.blocks.memory),
    state: FormExtras = {},
  ) =>
    ssr(
      <MemoryConnectionForm
        settings={nextSettings}
        snapshot={nextSnapshot}
        editor={editor}
        {...state}
        onEnabledChange={noop}
        onChange={noop}
        onSave={noop}
        onProbe={noop}
        onDiscard={noop}
        onReload={noop}
      />,
    );
  const catalog: ProviderCatalogItem[] = [
    makeProvider({
      id: "api-vertex", name: "Google Vertex AI", builtin: false, supportsOAuth: false,
      baseUrl: "https://aiplatform.googleapis.com", api: "google-vertex",
      models: [makeProviderModel({ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", modalities: ["text"] })],
    }),
    makeProvider({
      id: "openai-codex", name: "OpenAI Codex", supportsApiKey: false, authType: "oauth",
      models: [makeProviderModel({ id: "gpt-5.4", name: "GPT-5.4", modalities: ["text"] })],
    }),
    makeProvider({
      id: "anthropic", name: "Anthropic", supportsApiKey: false, authType: "oauth", authenticated: false,
      models: [makeProviderModel({ id: "claude-sonnet-4-6", name: "Claude Sonnet", modalities: ["text"] })],
    }),
  ];

  it("keeps secondary surfaces on connection fields and locks edits without disabling inputs while probing", () => {
    const editor = memoryConnectionEditor(settings.blocks.memory);
    for (const nextEditor of [editor, { ...editor, draft: { ...editor.draft, privateBank: "", sharedBank: "" } }]) {
      const formHtml = renderConnForm(settings, snapshot, nextEditor) .match(/<form\b[^>]*aria-label="长期记忆连接设置"[\s\S]*?<\/form>/)?.[0] ?? "";
      const fields = formHtml.match(/<input\b[^>]*class="[^"]*\binput\b[^"]*"[^>]*>/g) ?? [];
      expect(fields).toHaveLength(5);
      for (const f of fields) expect(f).toContain("input--secondary");
      expect(fields.filter((f) => f.includes('type="password"'))).toHaveLength(2);
    }

    const probing = renderConnForm(settings, snapshot, undefined, { pending: "probe", error: "上次连接失败" });
    expectContains(probing, 'aria-busy="true"', 'inert=""');
    expect(probing.indexOf('aria-label="测试连接"')).toBeLessThan(probing.indexOf("上次连接失败"));
    const inputs = probing.match(/<input\b[^>]*>/g) ?? [];
    expect(inputs.length).toBeGreaterThanOrEqual(7);
    for (const f of inputs) {
      if (f.includes('aria-label="启用知识整理指引"')) expect(f).toContain("disabled"); else expect(f).not.toContain("disabled");
    }
    const probeBtn = probing.match(/<button\b[^>]*aria-label="测试连接"[^>]*>/)?.[0];
    expect(probeBtn).toContain('data-pending="true"');
    expect(probeBtn).not.toMatch(/\sdisabled=/);

    const saving = renderConnForm(settings, snapshot, undefined, { pending: "save" });
    expect(saving).not.toContain("正在测试连接");
    expect(saving.match(/<button\b[^>]*aria-label="测试连接"[^>]*>/)?.[0]).toContain("disabled");
    for (const f of renderConnForm(settings, snapshot, undefined, { connected: false }).match(/<input\b[^>]*>/g) ?? []) {
      expect(f).toContain("disabled");
    }
  });

  it("collapses embedding/rerank disclosure by default for local ONNX with live summary and auto-expands on custom config or errors", () => {
    expect(kuloMemoryConnections(settings, catalog).map((c) => c.id)).toEqual(["api-vertex", "openai-codex"]);
    const defaultDraft = initialMemoryModelsDraft(undefined, settings, catalog);
    expect(defaultDraft).toMatchObject({
      provider: "kulo", connectionId: "api-vertex", model: "gemini-3.8-flash",
      embeddingsProvider: "onnx", rerankerProvider: "onnx",
    });

    const defaultHtml = renderConnForm(settings, snapshot, undefined, { providers: catalog, modelsDraft: defaultDraft });
    expectContains(
      defaultHtml,
      "理解模型来源", "Google Vertex AI", "gemini-3.8-flash", "向量与重排模型",
      "本机 ONNX / intfloat/multilingual-e5-small (384d) · 本机 ONNX / hindsight-ai/hs-rerank-1",
      'aria-expanded="false"', "向量模型（Embedding）", "重排模型（Rerank）",
    );

    for (const [label, patch, extra] of [
      ["remote embeddings", { embeddingsProvider: "openai" as const, embeddingsModel: "text-embedding-3-large" }, {}],
      ["remote reranker", { rerankerProvider: "siliconflow" as const, rerankerModel: "BAAI/bge-reranker-v2-m3" }, {}],
      ["custom ONNX model", { embeddingsModel: "BAAI/bge-m3", embeddingsDimensions: "1024" }, {}],
      ["validation error", {}, { modelsError: "请填写 TEI 向量服务地址。" }],
    ] as const) {
      const html = renderConnForm(
        settings, snapshot, undefined, { providers: catalog, modelsDraft: { ...defaultDraft, ...patch }, ...extra },
      );
      expect(html, label).toContain('aria-expanded="true"');
    }

    expect(
      buildMemoryModelsPayload({
        ...defaultDraft,
        connectionId: "openai-codex",
        model: "gpt-5.4",
        embeddingsProvider: "openai",
        embeddingsModel: "text-embedding-3-large",
        embeddingsBaseUrl: "https://embed.example/v1",
        embeddingsDimensions: "1536",
        rerankerProvider: "siliconflow",
        rerankerModel: "BAAI/bge-reranker-v2-m3",
        rerankerBaseUrl: "https://api.siliconflow.cn/v1",
      }),
    ).toEqual({
      model: { provider: "kulo", connectionId: "openai-codex", model: "gpt-5.4" },
      embeddings: { provider: "openai", model: "text-embedding-3-large", baseUrl: "https://embed.example/v1", dimensions: 1536 },
      reranker: { provider: "siliconflow", model: "BAAI/bge-reranker-v2-m3", baseUrl: "https://api.siliconflow.cn/v1" },
    });
  });

  it("prepares public requests without secrets, validates URLs, and builds assistant prefill prompts", () => {
    const req = createMemoryServiceRequest(draft, "tab-a", 3, "command-1");
    expect(req).toEqual({
      commandId: "command-1", clientId: "tab-a", expectedRevision: 3, operation: "deploy",
      model: { provider: "openai", model: "configured-model", baseUrl: "https://models.example/v1", connectionId: "api-existing" },
      embeddings: { provider: "onnx", model: "intfloat/multilingual-e5-small", dimensions: 384 },
      reranker: { provider: "onnx", model: "hindsight-ai/hs-rerank-1" },
    });
    expect(Object.keys(req)).not.toContain("secret");
    expect(() => createMemoryServiceRequest({ ...draft, baseUrl: "https://user:pw@models.example" }, "tab-a", 3))
      .toThrow("不能包含凭据");

    const vertexSettings = memSettings({}, {
      gatewayDisabled: true,
      defaultProvider: "api-vertex",
      defaultModel: "gemini-3.8-flash",
      customProviders: [{
        id: "api-vertex", name: "Google Vertex AI", api: "google-vertex",
        baseUrl: "https://aiplatform.googleapis.com", vertexProject: "p", vertexLocation: "global",
        models: [{ id: "gemini-3.8-flash" }],
      }],
    });
    const autoDraft = initialMemoryServiceDraft("deploy", snapshot, vertexSettings);
    expect(autoDraft).toMatchObject({ connectionId: "api-vertex", provider: "kulo", model: "gemini-3.8-flash" });
    const emptyForm = ssr(
      <MemoryServiceForm
        draft={{ ...autoDraft, model: "" }}
        snapshot={snapshot}
        settings={vertexSettings}
        busy={false}
        onChange={noop}
        onCancel={noop}
        onSubmit={noop}
      />,
    );
    const selectVals = [...emptyForm.matchAll(/<span\b[^>]*data-slot="select-value"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => m[1]);
    expect(selectVals).toContain("未选择");
    expect(selectVals.join(" ")).not.toContain("gemini-3.8-flash");

    const conns = kuloMemoryConnections(settings, catalog);
    const customModelDraft = {
      ...initialMemoryModelsDraft(undefined, settings, catalog),
      embeddingsModel: "BAAI/bge-m3",
      embeddingsDimensions: "1024",
      rerankerModel: "BAAI/bge-reranker-v2-m3",
    };
    const deployPrompt = buildMemoryServicePrefillPrompt({
      operation: "deploy", deviceName: "Macmini.local", draft: customModelDraft, connections: conns,
    });
    expectContains(
      deployPrompt,
      "Macmini.local", "Google Vertex AI", "provider: kulo, connectionId: api-vertex",
      "BAAI/bge-m3", "dimensions: 1024", "onnx-community/bge-reranker-v2-m3-ONNX", "待我确认后执行",
    );
    expect(
      initialMemoryModelsDraft(
        {
          embeddings: { provider: "onnx", model: "BAAI/bge-small-zh-v1.5", dimensions: 512 },
          reranker: { provider: "onnx", model: "BAAI/bge-reranker-v2-m3" },
        },
        settings,
        catalog,
      ),
    ).toMatchObject({ embeddingsModel: "Xenova/bge-small-zh-v1.5", rerankerModel: "onnx-community/bge-reranker-v2-m3-ONNX" });
    expect(
      buildMemoryServicePrefillPrompt({
        operation: "deploy", retry: true, deviceName: "Macmini.local", draft: customModelDraft, connections: conns,
      }),
    ).toContain("重新");
    expect(
      buildMemoryServicePrefillPrompt({
        operation: "configure", deviceName: "Macmini.local",
        draft: { ...customModelDraft, rerankerProvider: "rrf", rerankerModel: "" }, connections: conns,
      }),
    ).toContain("provider: rrf");
    requestMemoryAssistantPrefill(deployPrompt);
    expect(takeMemoryAssistantPrefill()).toBe(deployPrompt);
    expect(takeMemoryAssistantPrefill()).toBeNull();
  });

  it("submits credentials directly, masks saved keys, reconciles revisions, and separates runtime toggles", async () => {
    const editor = memoryConnectionEditor(settings.blocks.memory);
    const privReq = createMemoryConnectionRequest(
      {
        ...editor.draft, enabled: true, accessMode: "private-only", endpoint: "https://memory.example",
        endpoints: ["https://backup.example", ""], routerApiKey: "priv-key", workerApiKey: "unused-key",
      },
      3,
    );
    expect(privReq.connection).toEqual({
      endpoint: "https://memory.example", endpoints: ["https://backup.example"],
      accessMode: "private-only", banks: baseConn.banks,
    });
    expect(privReq.routerApiKey).toBe("priv-key");
    expect(privReq.workerApiKey).toBeUndefined();

    const saved = memSettings({ hasRouterApiKey: true, hasWorkerApiKey: true });
    Object.assign(saved.blocks.memory.value, { routerApiKey: "stored-r", workerApiKey: "stored-w" });
    const savedHtml = renderConnForm(saved);
    expect(savedHtml).toContain("已保存，留空保留");
    expect(savedHtml).not.toContain("stored-r");
    expect(createMemoryConnectionRequest({ ...memoryConnectionEditor(saved.blocks.memory).draft, clearRouterApiKey: true }, 1).clearRouterApiKey)
      .toBe(true);

    const editing = { ...editor, draft: { ...editor.draft, endpoint: "https://draft.example", routerApiKey: "draft-key" } };
    const toggle = vi.spyOn(kuloRest, "setMemoryEnabled")
      .mockResolvedValue({ ...snapshot, revision: 2, connection: { ...baseConn, enabled: true } });
    const knowledge = vi.spyOn(kuloRest, "setMemoryKnowledgeGuidance")
      .mockResolvedValue({ ...snapshot, revision: 2, connection: { ...baseConn, enabled: true, knowledgeGuidanceEnabled: true } });
    const enabledRes = await setSavedMemoryEnabled(settings.blocks.memory, true);
    expect(toggle).toHaveBeenCalledExactlyOnceWith({ enabled: true, expectedRevision: 1 });
    await setSavedMemoryKnowledgeGuidance(settings.blocks.memory, true);
    expect(knowledge).toHaveBeenCalledExactlyOnceWith({ enabled: true, expectedRevision: 1 });

    const acked = acknowledgeMemoryEnabled(editing, { ...settings.blocks.memory, revision: enabledRes.revision, value: enabledRes.connection }, 1);
    expect(acked).toMatchObject({ revision: 2, conflict: false, draft: { ...editing.draft, enabled: true } });
    expect(memoryConnectionDirty(acked)).toBe(true);
    expect(reconcileMemoryConnection(editing, { ...settings.blocks.memory, revision: 2, value: { ...baseConn, enabled: true } }))
      .toMatchObject({ revision: 1, conflict: true });
    expect(reconcileMemoryConnection(editor, { ...settings.blocks.memory, revision: 2, value: { ...baseConn, endpoint: "http://127.0.0.1:18888" } }).draft.endpoint)
      .toBe("http://127.0.0.1:18888");
  });

  it("guards job decisions, private secret inputs, install phases, and removes redundant job-card prose", async () => {
    const decide = vi.spyOn(kuloRest, "decideMemoryService").mockResolvedValue(snapshot);
    await expect(decideMemoryServiceJob(job, "tab-b", "confirm")).rejects.toThrow("发起操作的窗口");
    for (const status of ["awaiting-input", "running", "succeeded", "rejected"] as const) {
      await expect(decideMemoryServiceJob({ ...job, status }, "tab-a", "confirm")).rejects.toThrow("已经处理");
    }
    await decideMemoryServiceJob(job, "tab-a", "confirm");
    await decideMemoryServiceJob({ ...job, status: "failed" }, "tab-a", "confirm");
    await decideMemoryServiceJob({ ...job, id: "f1", status: "failed" }, "tab-a", "reject");
    expect(decide).toHaveBeenCalledTimes(3);

    const submit = vi.spyOn(kuloRest, "submitMemoryServiceInput").mockResolvedValue(snapshot);
    await expect(submitMemoryServiceSecret(input, "tab-b", "val")).rejects.toThrow("发起配置的窗口");
    await expect(submitMemoryServiceSecret({ ...input, expiresAt: 0 }, "tab-a", "val")).rejects.toThrow("失效");
    await submitMemoryServiceSecret(input, "tab-a", "val");
    expect(submit).toHaveBeenCalledExactlyOnceWith(input.id, { clientId: "tab-a", secret: "val" });

    const cardHtml = ssr(<MemoryServiceJobCard job={job} inputs={[]} clientId="tab-a" connected onChanged={noop} />);
    expect(cardHtml).toContain("确认部署");
    expect(cardHtml).not.toContain("所选模型服务将处理记忆内容");

    const secretHtml = ssr(
      <MemoryServiceJobCard
        job={{ ...job, status: "awaiting-input" }}
        inputs={[
          { ...input, id: "i-emb", field: "embeddingsApiKey", label: "向量模型 API Key" },
          { ...input, id: "i-rr", field: "rerankerApiKey", label: "重排模型 API Key" },
        ]}
        clientId="tab-a"
        connected
        onChanged={noop}
      />,
    );
    expect(secretHtml.match(/type="password"/g)).toHaveLength(2);
    expect(secretHtml).toContain('autoComplete="new-password"');

    const readyHtml = renderConnForm(
      settings, { ...snapshot, installed: true, running: true, phase: "ready", version: "1.2.1", model: job.model },
    );
    expect(readyHtml).toContain("运行中 · 1.2.1");
    const failedHtml = renderConnForm(settings, { ...snapshot, phase: "failed", model: job.model });
    expectContains(failedHtml, "部署失败", "清理未完成安装");
    expect(failedHtml).not.toContain("配置本机模型");

    for (const op of ["deploy", "configure", "uninstall"] as const) expect(isMemoryDialogueOperation(op)).toBe(true);
    for (const op of ["connect", "disconnect", "check"] as const) expect(isMemoryDialogueOperation(op)).toBe(false);
    expect(visibleMemoryDialogueJobs([{ ...job, id: "j1", status: "rejected" }, { ...job, id: "j2", status: "succeeded" }], "tab-a")).toEqual([]);
    expect(visibleMemoryDialogueJobs([{ ...job, id: "j2", status: "succeeded" }], "tab-a", new Set(["j2"])).map((j) => j.id)).toEqual(["j2"]);
  });

  it("renders built-in memory restraint, Hindsight takeover, and IdentityModule tabs", () => {
    const activeState: BuiltinMemoryStateView = {
      enabled: true, revision: 1, clearTargetEpoch: 0, appliedClearEpoch: 0,
      engineEpoch: 1, clearedAt: null, supersededByHindsight: false,
    };
    const builtHtml = ssr(<BuiltinMemorySection connected initialState={activeState} />);
    expectContains(builtHtml, "启用内置记忆", "清空内置记忆");
    expect(builtHtml.match(/role="switch"/g)).toHaveLength(1);
    expect(builtHtml.match(/<button\b/g)).toHaveLength(1);

    const takeoverHtml = ssr(
      <BuiltinMemorySection connected hindsightEnabled initialState={{ ...activeState, supersededByHindsight: true }} />,
    );
    expect(takeoverHtml).toContain("由 Hindsight 接管");
    expect(takeoverHtml.match(/<input\b[^>]*role="switch"[^>]*>/)?.[0]).toContain("disabled");

    const failoverHtml = ssr(<BuiltinMemorySection connected hindsightEnabled initialState={activeState} />);
    expect(failoverHtml).not.toContain("由 Hindsight 接管");
    expect(failoverHtml.match(/<input\b[^>]*role="switch"[^>]*>/)?.[0]).not.toContain("disabled");

    const loadingHtml = ssr(<BuiltinMemorySection connected />);
    expect(loadingHtml).not.toContain("已启用");
    expect(loadingHtml.match(/<button\b[^>]*>清空内置记忆<\/button>/)?.[0]).toContain("disabled");

    const collapsedPanel = ssr(
      <MemoryServicePanel settings={memSettings({ value: { ...baseConn, enabled: false } })} onSettingsUpdated={noop} />,
    );
    expectContains(collapsedPanel, "Hindsight 记忆服务（高级）", 'aria-expanded="false"');
    const expandedPanel = ssr(
      <MemoryServicePanel settings={memSettings({ value: { ...baseConn, enabled: true } })} onSettingsUpdated={noop} />,
    );
    expect(expandedPanel).toContain('aria-expanded="true"');
    expect(expandedPanel).toMatch(/<h3\b[^>]*>长期记忆<\/h3>/);

    const idSettings = memSettings({
      hasRouterApiKey: true,
      hasWorkerApiKey: true,
      value: { ...baseConn, endpoints: ["https://b1.example", "https://b2.example"] },
    });
    const idHtml = ssr(<IdentityModule settings={idSettings} onSettingsUpdated={noop} />);
    expectContains(idHtml, "身份约定", "协作关系", "长期记忆", "近期工作", "备用地址 1", "备用地址 2");
    expect(idHtml).not.toContain("工作台名称");
    expect(idHtml.match(/data-inert="true"/g)).toHaveLength(3);

    const asyncSaved = async () => true;
    const controls: PersonalityControls = {
      snapshot: {
        revision: 2,
        settings: { relationshipUpdate: { enabled: true, intervalDays: 1 }, recentWorkEnabled: true },
        relationshipStatus: { lastCheckedAt: 1, lastUpdatedAt: 1, nextRunAt: 2, lastResult: "unchanged" },
        identityProposal: null,
      },
      schedule: { enabled: true, intervalDays: 1 },
      setSchedule: noop,
      loading: false,
      error: undefined,
      conflict: false,
      saving: false,
      savingField: null,
      dirty: false,
      recent: null,
      recentLoading: false,
      recentError: undefined,
      refresh: asyncNoop,
      loadRecent: asyncNoop,
      saveSchedule: asyncSaved,
      setRelationshipEnabled: asyncSaved,
      setRecentEnabled: asyncSaved,
      retryRelationship: asyncSaved,
      retryRecent: asyncSaved,
      dismissProposal: asyncNoop,
      discard: noop,
      reload: asyncNoop,
    };
    const relHtml = ssr(<RelationshipUpdateControls controls={controls} />);
    expect(relHtml).toContain("更新间隔");
    expect(relHtml).not.toContain("无需更新");
  });
});
