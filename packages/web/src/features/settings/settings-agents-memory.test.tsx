import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import * as fx from "../../../test/helpers/fixtures";
import { cnt, has, ssr } from "../../../test/helpers/ssr-harness";
import { kuloRest } from "../../kulo-api";
import { setLanguage } from "../../kulo-i18n";
import { AgentPresetFields, applyEscalationModelChange, applyExternalModelChange } from "./agent-preset-fields";
import { AgentsModule } from "./agents-module";
import { BuiltinMemorySection } from "./builtin-memory-section";
import * as card from "./external-agent-connect-card";
import { ExternalClientsList, ExternalClientsModule } from "./external-agents-list";
import { IdentityModule } from "./identity-module";
import * as msd from "./memory-service-dialogue";
import * as msm from "./memory-service-models";
import * as msp from "./memory-service-panel";
import { advanceSettingsAssistantPageScope, getSettingsAssistantShortcuts } from "./settings-assistant-actions";
import { SETTINGS_MODULES, toProviderModelItem, type ProviderModelGroup } from "./settings-helpers";
import * as wrs from "./worker-role-settings";
import { WorkersModule } from "./workers-module";

const { eq, is, len, makeEnvNode, makeProvider, makeProviderModel, makeRole, makeSettings, mo, noop, rej, thr } = fx;
afterEach(() => vi.restoreAllMocks());

describe("external agents, connect cards, workers, and role mutations", () => {
  const dev = (id: string, name: string, online = true) => makeEnvNode({ id, name, online });
  const device = dev("mac", "开发电脑"), macbook = dev("macbook", "Macbook"), macMini = dev("local", "MacMini");
  const mkScan = (devs: P.EnvNodeDescriptor[], cands: P.ExternalAgentScanCandidate[]): P.ExternalAgentScanResult =>
    ({ scannedAt: 1, devices: devs, candidates: cands });
  const cand = (
    kind: P.ExternalAgentScanCandidate["kind"], label: string,
    d: { id: string; name: string }, extra: Partial<P.ExternalAgentScanCandidate> = {},
  ): P.ExternalAgentScanCandidate => ({
    kind, label, status: "supported", envId: d.id, envName: d.name, online: true, installed: true, alreadyConnected: false, ...extra,
  });
  const codexExt = { kind: "codex" as const, envId: "mac", version: "1.0", verifiedAt: 123 };
  const extRole0 = makeRole("codex-architect", "Codex 架构师", {
    modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast", externalClientId: "codex:mac", external: codexExt,
  });
  const codexClient: P.ExternalClientConnection = {
    id: "codex:mac", kind: "codex", envId: "mac", version: "1.0", verifiedAt: 123, updatedAt: 123,
    models: [
      {
        id: "astra", name: "Astra", efforts: ["low", "medium", "high"], isDefault: true,
        serviceTiers: [{ id: "fast", name: "Fast" }, { id: "ultrafast", name: "Ultra Fast" }],
      },
      { id: "sol", name: "Sol", efforts: ["low", "medium"] },
    ],
  };
  const sFix = (over: Parameters<typeof makeSettings>[0] = {}) => makeSettings({
    ...over,
    blocks: {
      roles: { revision: 1, value: P.defaultRolePresets() },
      model: { value: { ...makeSettings().blocks.model.value, gatewayDisabled: true } },
      ...over.blocks,
    },
  });
  const rc = (
    mode: "client" | "personal",
    o: Partial<{ initialScan: P.ExternalAgentScanResult; envs: P.EnvNodeDescriptor[]; currentDeviceId: string }> = {},
  ) => ssr(
    <card.ExternalAgentConnectCard mode={mode} clientId="tab-1" connected envs={o.envs ?? [device]}
      currentDeviceId={o.currentDeviceId} initialScan={o.initialScan} onClose={vi.fn()} />,
  );
  const rl = (
    clients: P.ExternalClientConnection[],
    roles: Record<string, P.RolePreset> = {},
    envs?: P.EnvNodeDescriptor[],
    actions = false,
  ) => ssr(
    <ExternalClientsList clients={clients} roles={roles} envs={envs}
      onRefreshClient={actions ? vi.fn() : undefined}
      onVerifyClient={actions ? vi.fn() : undefined}
      onRemoveClient={actions ? vi.fn() : undefined} />,
  );

  it.each([true, false])("scopes shortcuts and advances scope (%s)", (hasModel) => {
    eq(getSettingsAssistantShortcuts("workers", hasModel, "dark"), [
      { id: "connect-agent-client", label: "连接 Agent 客户端", kind: "agent", action: "client" },
      { id: "connect-personal-agent", label: "连接 Personal Agent", kind: "agent", action: "personal" },
    ]);
    for (const p of ["models", "appearance", "connections", "capabilities"] as const) {
      is(getSettingsAssistantShortcuts(p, hasModel, "dark").some((i) => i.kind === "agent"), false);
    }
    const cur = { active: true, module: "workers" as const, generation: 20 };
    is(advanceSettingsAssistantPageScope(cur, true, "workers"), cur);
    const closed = advanceSettingsAssistantPageScope(cur, false, "workers");
    const reopened = advanceSettingsAssistantPageScope(closed, true, "workers");
    eq([closed.generation, reopened.generation, advanceSettingsAssistantPageScope(reopened, true, "models").generation], [21, 22, 23]);
  });

  it("renders AgentsModule, candidates, login hints, device priority, Grok, derived ACP", () => {
    has(ssr(<AgentsModule settings={sFix({ externalClients: { [codexClient.id]: codexClient } })} envs={[device]} onSettingsUpdated={vi.fn()} />),
      ["智能体", "第三方 Agent", "运行设置", "Codex @ 开发电脑"]);

    const d1 = dev("mac", "MacMini"), d2 = dev("book", "Macbook");
    const scan = mkScan([d1, d2], [
      cand("codex", "Codex", d1, { version: "0.9.1" }),
      cand("claude-code", "Claude Code", d2, { version: "1.2.0" }),
      cand("antigravity", "Antigravity", d1, { alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: true, version: "2.0.0" }),
      cand("dsh", "DeepSeek Harness", d1, { installed: false }),
    ]);
    const part = card.partitionExternalAgentScan(scan);
    eq([part.multiDevice, part.connectable.map((i) => i.kind), part.missingLabels], [true, ["codex", "claude-code"], ["DeepSeek Harness"]]);
    has(rc("client", { initialScan: scan }), [
      "连接 Agent 客户端", "Codex", "MacMini · 0.9.1", "Claude Code", "Macbook · 1.2.0",
      "Antigravity", "已连接", "全部连接（2）", "未检测到：", "DeepSeek Harness",
    ]);
    has(rc("personal"), ["连接 Personal Agent", "Grok Bot", "实验", "本机调试地址", "Bot 名称", "检查并保存"],
      ["ChatGPT Dots", "Meta Muse", "暂未开放"]);

    const authScan = mkScan([d1], [
      cand("claude-code", "Claude Code", d1, { authenticated: false, version: "2.1.0" }),
      cand("antigravity", "Antigravity", d1, {
        authenticated: null, alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: false, version: "1.5.5",
      }),
    ]);
    eq(card.partitionExternalAgentScan(authScan).connectable.map((c) => c.kind), ["antigravity"]);
    has(rc("client", { initialScan: authScan }), ["未登录", "claude auth login", "验证并启用", "手动指定客户端路径"]);

    const prioScan = mkScan([macMini, macbook], [
      cand("codex", "Codex", macMini, { version: "0.171.0" }),
      cand("grok", "Grok Build", macbook, { authenticated: false, version: "1.0.92" }),
      ...(["cursor", "opencode", "gemini-cli", "kiro"] as const).map((k, i) =>
        cand(k, ["Cursor Agent", "OpenCode", "Gemini CLI", "Kiro CLI"][i]!, macbook, { installed: false })),
    ]);
    const prio = card.partitionExternalAgentScan(prioScan, "macbook");
    eq([prio.onlineDevices.map((i) => i.id), prio.installed.map((i) => i.kind)], [["macbook", "local"], ["grok", "codex"]]);
    is(card.formatMissingExternalAgentLabels(prio.missingLabels, (zh) => zh), "Cursor Agent · OpenCode · Gemini CLI 等 4 项");
    has(rc("client", { currentDeviceId: "macbook", envs: [macMini, macbook], initialScan: prioScan }), ["grok login", "等 4 项"]);

    const pScan = mkScan([macbook], [
      cand("grok-bot", "Grok Bot", macbook, { status: "experimental", installed: false, desktopAppInstalled: true, version: "1.1.0" }),
    ]);
    has(rc("personal", { currentDeviceId: "macbook", envs: [macbook], initialScan: pScan }), ["已安装 1.1.0"]);

    const kimi = makeRole("kimi-code", "Kimi Code", {
      externalClientId: "acp:macbook:kimi-code",
      external: { kind: "acp", envId: "macbook", agentRef: "kimi-code", executable: "/usr/local/bin/kimi-code", acpArgs: ["acp"], verifiedAt: 10 },
    });
    const derived = P.deriveConnectedExternalClients({ [kimi.id]: kimi });
    mo(derived[0], { id: "acp:macbook:kimi-code", label: "Kimi Code", acpArgs: ["acp"] });
    has(rl(derived, { [kimi.id]: kimi }, [macbook]), ["Kimi Code @ Macbook"]);
    eq(card.parseAcpArgsInput('acp --profile "my profile" --fast'), ["acp", "--profile", "my profile", "--fast"]);
  });

  it("distinguishes identically named devices and clients during setup and in role options", () => {
    const other = dev("studio", device.name);
    const envs = [device, other];
    const clients = [codexClient, { ...codexClient, id: "codex:studio", envId: "studio" }];
    const initialScan = mkScan(envs, envs.map((d) => cand("codex", "Codex", d)));
    has(rc("client", { initialScan, envs }), ["连接 Codex（开发电脑 · mac）", "连接 Codex（开发电脑 · studio）"]);
    const names = ["Codex @ 开发电脑 · codex:mac", "Codex @ 开发电脑 · codex:studio"];
    has(rl(clients, {}, envs, true), names);
    has(ssr(<AgentPresetFields value={extRole0} externalClients={clients} envs={envs} onChange={noop} />), names);
    const settings = sFix({ blocks: { roles: { revision: 1, value: { [extRole0.id]: extRole0 } } },
      externalClients: Object.fromEntries(clients.map((c) => [c.id, c])) });
    has(ssr(<WorkersModule settings={settings} envs={envs} onSettingsUpdated={noop} />), ["Codex @ 开发电脑 · codex:mac · astra"]);
    const acp = ["alpha", "beta"].map((agentRef) => ({
      ...codexClient, kind: "acp" as const, id: `acp:mac:${agentRef}`, label: "Kimi", agentRef,
    }));
    has(rl(acp, {}, [device]), ["Kimi @ 开发电脑 · acp:mac:alpha", "Kimi @ 开发电脑 · acp:mac:beta"]);
  });

  it("renders ExternalClientsList/Module summaries and all client statuses", () => {
    const tester = makeRole("codex-tester", "Codex 测试员", { externalClientId: "codex:mac", external: codexExt });
    const hermesClient: P.ExternalClientConnection = {
      id: "hermes:mac", kind: "hermes", envId: "mac", version: "0.4.0", verifiedAt: 123, updatedAt: 123, models: [],
    };
    const openclawClient: P.ExternalClientConnection = {
      id: "openclaw:mac", kind: "openclaw", envId: "mac", updatedAt: 123, models: [],
    };
    has(rl([codexClient], { ...P.defaultRolePresets(), [extRole0.id]: extRole0, [tester.id]: tester }, [device], true),
      ["Codex @ 开发电脑", "已连接", "刷新模型", "2 个模型", "2 个智能体使用", 'aria-label="Codex @ 开发电脑连接操作"']);
    has(rl([hermesClient, openclawClient], {}, [device], true), [
      "Hermes Agent @ 开发电脑", "OpenClaw @ 开发电脑", "已连接", "待验证", "验证连接",
    ]);
    has(rl([], P.defaultRolePresets()), ["暂无已连接的第三方 Agent"]);
    has(rl([{ ...codexClient, verifiedAt: undefined }], {}, [device], true), ["验证连接"]);
    has(ssr(<ExternalClientsModule settings={sFix()} envs={[device]} onSettingsUpdated={vi.fn()} />), ["第三方 Agent", "连接客户端"]);

    const hermesScan = mkScan([device], [
      cand("hermes", "Hermes Agent", device, { version: "0.4.0" }),
      cand("openclaw", "OpenClaw", device, { alreadyConnected: true, connectedVerified: true, version: "1.0.0" }),
    ]);
    has(rc("client", { initialScan: hermesScan }), ["Hermes Agent", "OpenClaw", "已连接", "0.4.0"]);

    for (const [client, envs, status] of [
      [{ ...codexClient, verifiedAt: undefined }, undefined, "待验证"],
      [codexClient, [dev("mac", "开发电脑", false)], "设备离线"],
      [{ ...codexClient, id: "grok-bot:mac", kind: "grok-bot" as const, experimental: true, verifiedAt: undefined }, undefined, "实验"],
      [{ ...codexClient, id: "dots:mac", kind: "dots" as const, verifiedAt: undefined }, undefined, "待支持"],
      [{ ...codexClient, id: "muse:mac", kind: "muse" as const, verifiedAt: undefined }, undefined, "待支持"],
    ] as const) has(rl([client], {}, envs ? [...envs] : undefined), [status]);
  });

  const defModel = { ...makeSettings().blocks.model.value, defaultProvider: "api-demo", defaultModel: "demo-model", thinkingLevel: "careful" };
  const groups: ProviderModelGroup[] = [{
    providerId: "api-demo", label: "Demo",
    models: [toProviderModelItem({ id: "demo-model", thinkingLevels: [{ id: "careful", label: "仔细思考", value: "high" }] })],
  }];
  const agent = makeRole("analyst", "数据分析师", {
    readOnly: true, allowSubagents: true, whenToUse: "核实统计分析与数据质量。", prompt: "先核实数据来源，再完成分析。", thinkingLevel: "auto",
  });
  const rf = (o: Partial<{ value: P.RolePreset; groups: ProviderModelGroup[]; isCreating: boolean; isDisabled: boolean; externalClient: P.ExternalClientConnection }> = {}) =>
    ssr(<AgentPresetFields value={o.value ?? agent} onChange={noop} groups={o.groups ?? groups}
      defaultModel={defModel} externalClient={o.externalClient} isCreating={o.isCreating} isDisabled={o.isDisabled} />);

  it("renders unified workers, built-in fields, char counters, disabled & nav entry", () => {
    const base = P.defaultRolePresets();
    const arch: P.RolePreset = {
      ...base.architect!, modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast", externalClientId: codexClient.id, external: codexExt,
    };
    const wHtml = ssr(<WorkersModule settings={sFix({
      blocks: { roles: { revision: 2, value: { ...base, architect: arch } } }, externalClients: { [codexClient.id]: codexClient },
    })} envs={[device]} onSettingsUpdated={vi.fn()} />);
    has(wHtml, ["架构师", "Codex @ 开发电脑 · astra · 高 · Ultra Fast", "新建智能体"], ["外部客户端", "恢复默认"]);
    has(ssr(<WorkersModule settings={sFix({ blocks: { roles: { revision: 1, value: {} } } })} envs={[device]} onSettingsUpdated={vi.fn()} />),
      ["暂无已配置的外部智能体"], ["新建智能体", "恢复默认"]);
    has(ssr(<WorkersModule settings={sFix({
      blocks: { roles: { revision: 2, value: { [extRole0.id]: { ...extRole0, allowSubagents: true } } } },
      externalClients: { [codexClient.id]: codexClient },
    })} envs={[device]} onSettingsUpdated={vi.fn()} />), ["跨智能体协作"]);

    const [edit, create] = [rf(), rf({ isCreating: true })];
    for (const html of [edit, create]) {
      has(html, [
        "智能体名称", "只读模式", "允许跨智能体协作", "智能体模型", "默认思考强度", "遇卡升级模型",
        "负责任务", "智能体系统提示词", agent.label, agent.whenToUse, agent.prompt, "kulo-form-field",
      ], ["kulo-settings-list", "kulo-settings-row", 'role="radio', "允许子智能体"]);
      cnt(html, /role="switch"/g, 2);
      cnt(html, /aria-haspopup="listbox"/g, 3);
    }
    setLanguage("en");
    has(rf(), ["Allow cross-agent collaboration"], ["Allow subagents"]);
    setLanguage("zh-CN");
    has(create, ["智能体标识"]);
    has(edit, [], ["智能体标识"]);
    has(rf({ value: { ...agent, thinkingLevel: "auto" } }), ["自动"]);
    has(rf({ value: { ...agent, thinkingLevel: "careful" } }), ["仔细思考"]);
    has(rf({ value: { ...agent, modelId: "demo-model" } }), ["demo-model · Demo"]);
    has(rf({ value: { ...agent, modelId: "missing-model" } }), ["missing-model（未添加）"]);
    has(rf({ value: { ...agent, provider: "api-missing", modelId: "saved-model", thinkingLevel: "saved-effort" }, groups: [] }),
      ["saved-model", "saved-effort"]);

    const countHtml = rf({ value: { ...agent, whenToUse: "中文😀", prompt: "测试代码🚀完成" } });
    expect(countHtml).toMatch(/3\s*字/);
    expect(countHtml).toMatch(/7\s*字/);
    const tas = countHtml.match(/<textarea\b[^>]*>/g) ?? [];
    len(tas, 2);
    for (const ta of tas) expect(ta).not.toMatch(/maxlength=/i);
    cnt(rf({ isDisabled: true }), /<fieldset\b[^>]*disabled=""/g, 3);

    const titles = SETTINGS_MODULES.map((m) => m.title);
    len(titles.filter((t) => t === "智能体"), 1);
    expect(titles).not.toContain("并发与运行");
    expect(titles).not.toContain("Worker 配置");
  });

  it("switches engines, hides unsupported efforts, updates auto-escalation", () => {
    const toExt = wrs.switchRoleEngine(P.defaultRolePresets().coder!, codexClient);
    mo(toExt, { externalClientId: codexClient.id, external: { kind: "codex" } });
    eq([toExt.provider, toExt.modelId], [undefined, undefined]);
    const back = wrs.switchRoleEngine({ ...toExt, modelId: "astra", serviceTier: "fast" }, undefined);
    eq([back.thinkingLevel, back.external, back.externalClientId, back.modelId, back.serviceTier],
      ["auto", undefined, undefined, undefined, undefined]);

    const agy: P.ExternalClientConnection = {
      id: "antigravity:local", kind: "antigravity", envId: "local", verifiedAt: 100, updatedAt: 100,
      models: [
        { id: "claude-opus", name: "Claude Opus", efforts: ["low", "medium", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "orchestrator-neon", name: "Orchestrator (Neon)", effortCapability: "unsupported" },
      ],
    };
    const agyRole: P.RolePreset = {
      ...agent, id: "agy-worker", externalClientId: agy.id,
      external: { kind: "antigravity", envId: "local", verifiedAt: 100 }, modelId: "claude-opus", thinkingLevel: "xhigh",
    };
    has(rf({ value: agyRole, externalClient: agy }), ["默认思考强度"]);
    const switched = applyExternalModelChange(agyRole, "orchestrator-neon", agy.models, "antigravity");
    mo(switched, { modelId: "orchestrator-neon", thinkingLevel: "auto" });
    has(rf({ value: switched, externalClient: agy }), [], ["默认思考强度"]);
    is(applyExternalModelChange(agyRole, "flash",
      [{ id: "flash", name: "Flash", efforts: ["low", "medium"], effortCapability: "supported" }], "antigravity").thinkingLevel, "auto");
    has(rf({ value: { ...agyRole, modelId: undefined, thinkingLevel: "xhigh" }, externalClient: { ...agy, models: [] } }),
      ["默认思考强度"], ["遇卡升级模型"]);

    const strong: ProviderModelGroup[] = [
      ...groups,
      { providerId: "anthropic-cloud", label: "Anthropic", models: [toProviderModelItem({ id: "claude-opus-4", reasoning: true })] },
    ];
    const esc = applyEscalationModelChange(agent, "anthropic-cloud::claude-opus-4", strong);
    eq(esc.escalationModel, { provider: "anthropic-cloud", modelId: "claude-opus-4" });
    has(rf({ value: esc, groups: strong }), ["claude-opus-4"]);
    has(rf({ value: esc, groups: [] }), ["claude-opus-4"]);
    is(applyEscalationModelChange(esc, "__disabled__", strong).escalationModel, undefined);
  });

  it("commits role mutations, rebases drafts, rejects invalid/failing mutations", async () => {
    const analyst = makeRole("analyst", "分析师", { provider: "api-demo", modelId: "saved-model", thinkingLevel: "high" });
    const writer = makeRole("writer", "写作者");
    const extRole = makeRole("codex-mac", "Mac 开发者", { external: codexExt, dispatchPolicy: { defaultFor: ["coding"], projectIds: ["kulo"] } });
    const saved = { analyst, writer, [extRole.id]: extRole };
    const internalOnly = (r: Record<string, P.RolePreset>) =>
      Object.fromEntries(Object.entries(r).filter(([, v]) => !v.external && !v.externalClientId));
    const echoSave = () => vi.fn(async (rev: number, value: Record<string, P.RolePreset>) =>
      makeSettings({ globalRevision: rev + 1, blocks: { roles: { revision: rev + 1, value } } }));
    const runMut = (mut: wrs.RoleMutation, save = echoSave(), value: Record<string, P.RolePreset> = saved) =>
      wrs.commitRoleMutation({ revision: 8, value }, mut, save);

    const prev = internalOnly(saved);
    const draft = {
      ...prev, analyst: { ...analyst, prompt: "本地未保存提示词。", modelId: "draft-model", readOnly: true },
      writer: { ...writer, label: "本地未保存名称" },
    };
    const save = echoSave();
    const res = await runMut({ kind: "enabled", id: analyst.id, enabled: false }, save);
    mo(save.mock.calls[0]![1], { analyst: { enabled: false, prompt: analyst.prompt }, writer, [extRole.id]: extRole });
    is(saved.analyst.enabled, true);
    const incoming = internalOnly(res.blocks.roles.value);
    eq(wrs.rebaseRoleDrafts(prev, draft, incoming), { ...draft, analyst: { ...draft.analyst, enabled: false } });
    eq(wrs.rebaseRoleDrafts(prev, prev, incoming), incoming);

    const created = { ...writer, id: "editor", label: "编辑者" };
    mo(wrs.rebaseRoleDrafts(prev, draft, internalOnly((await runMut({ kind: "create", role: created })).blocks.roles.value)),
      { editor: created, analyst: { prompt: "本地未保存提示词。" } });
    eq(wrs.rebaseRoleDrafts(prev, { analyst, writer: draft.writer },
      internalOnly((await runMut({ kind: "delete", id: analyst.id })).blocks.roles.value)), { writer: draft.writer });

    const restored = wrs.roleMutationValue(
      { ...saved, architect: { ...P.defaultRolePresets().architect!, externalClientId: "codex:mac", external: codexExt } },
      { kind: "restore" },
    );
    eq([internalOnly(restored), restored.architect?.external, restored[extRole.id], restored.analyst],
      [P.defaultRolePresets(), undefined, extRole, undefined]);

    const rebased = wrs.rebaseRoleDrafts(
      { analyst, writer },
      { analyst: { ...analyst, provider: undefined, prompt: "本地提示词" }, writer },
      { analyst: { ...analyst, enabled: false, thinkingLevel: "medium" }, writer },
    );
    eq(rebased.analyst, { ...analyst, enabled: false, thinkingLevel: "medium", provider: undefined, prompt: "本地提示词" });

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
    ] as [wrs.RoleMutation, Record<string, P.RolePreset>][]) await rej(runMut(mut, rejectSave, src));
    expect(rejectSave).not.toHaveBeenCalled();
  });
});

describe("memory service connection, models, and progressive disclosure", () => {
  const baseConn = {
    enabled: false, endpoint: "http://127.0.0.1:8888", endpoints: [] as string[],
    caCertPem: "", routerApiKeyEnv: "", workerApiKeyEnv: "", authFile: "",
    autoAttachTopLevelRouters: false, banks: { private: "kulo-core", shared: "kulo-shared" },
  };
  const memS = (mem: Partial<P.KuloSettingsView["blocks"]["memory"]> = {}, model: Partial<P.KuloSettingsView["blocks"]["model"]["value"]> = {}) =>
    makeSettings({
      blocks: {
        presentation: { revision: 1, value: { agentName: "Kulo", workbenchName: "Kulo's table" } },
        model: {
          revision: 1, hasApiKey: false,
          value: { baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions", defaultModel: "", thinkingLevel: "off", customProviders: [], ...model },
        },
        memory: { revision: 1, hasRouterApiKey: false, hasWorkerApiKey: false, ...mem, value: { ...baseConn, ...mem.value } },
      },
    });
  const settings = memS();
  const snapshot: P.MemoryServiceSnapshot = {
    revision: 3, deviceName: "主脑 Mac", platform: "darwin", installed: false, running: false, connection: baseConn, jobs: [], inputs: [],
  };
  const draft: msd.MemoryServiceDraft = {
    operation: "deploy", provider: "openai", model: "configured-model", baseUrl: "https://models.example/v1",
    connectionId: "api-existing", embeddingsProvider: "onnx", embeddingsConnectionId: "",
    embeddingsModel: "intfloat/multilingual-e5-small", embeddingsBaseUrl: "", embeddingsDimensions: "384",
    rerankerProvider: "onnx", rerankerConnectionId: "", rerankerModel: "hindsight-ai/hs-rerank-1", rerankerBaseUrl: "", deleteData: false,
  };
  const job: P.MemoryServiceJob = {
    id: "job-1", clientId: "tab-a", operation: "deploy", status: "awaiting-confirmation", stage: "等待确认",
    title: "部署 Hindsight", changes: ["本机保存记忆"], deviceName: "主脑 Mac", createdAt: 1, updatedAt: 1,
    model: { provider: "openai", model: "configured-model" },
  };
  const input: P.MemoryServiceSecretInput = {
    id: "input-1", jobId: job.id, clientId: "tab-a", field: "modelApiKey", label: "理解模型 API Key", status: "pending", expiresAt: Date.now() + 60_000,
  };
  type FormExtras = Pick<
    Parameters<typeof msp.MemoryConnectionForm>[0],
    "pending" | "error" | "enabledError" | "probe" | "connected" | "providers" | "modelsDraft" | "modelsError"
  >;
  const rcf = (ns = settings, nsSnap = snapshot, editor = msp.memoryConnectionEditor(ns.blocks.memory), st: FormExtras = {}) => ssr(
    <msp.MemoryConnectionForm settings={ns} snapshot={nsSnap} editor={editor} {...st}
      onEnabledChange={noop} onChange={noop} onSave={noop} onProbe={noop} onDiscard={noop} onReload={noop} />,
  );
  const catalog: P.ProviderCatalogItem[] = [
    makeProvider({
      id: "api-vertex", name: "Google Vertex AI", builtin: false, supportsOAuth: false, baseUrl: "https://aiplatform.googleapis.com",
      api: "google-vertex", models: [makeProviderModel({ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", modalities: ["text"] })],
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

  it("keeps secondary surfaces and locks edits without disabling inputs while probing", () => {
    const editor = msp.memoryConnectionEditor(settings.blocks.memory);
    for (const nextEd of [editor, { ...editor, draft: { ...editor.draft, privateBank: "", sharedBank: "" } }]) {
      const formHtml = rcf(settings, snapshot, nextEd).match(/<form\b[^>]*aria-label="长期记忆连接设置"[\s\S]*?<\/form>/)?.[0] ?? "";
      const fields = formHtml.match(/<input\b[^>]*class="[^"]*\binput\b[^"]*"[^>]*>/g) ?? [];
      len(fields, 5);
      for (const f of fields) expect(f).toContain("input--secondary");
      len(fields.filter((f) => f.includes('type="password"')), 2);
    }

    const probing = rcf(settings, snapshot, undefined, { pending: "probe", error: "上次连接失败" });
    has(probing, ['aria-busy="true"', 'inert=""']);
    expect(probing.indexOf('aria-label="测试连接"')).toBeLessThan(probing.indexOf("上次连接失败"));
    const inputs = probing.match(/<input\b[^>]*>/g) ?? [];
    expect(inputs.length).toBeGreaterThanOrEqual(7);
    for (const f of inputs) {
      if (f.includes('aria-label="启用知识整理指引"')) expect(f).toContain("disabled");
      else expect(f).not.toContain("disabled");
    }
    const probeBtn = probing.match(/<button\b[^>]*aria-label="测试连接"[^>]*>/)?.[0] ?? "";
    has(probeBtn, ['data-pending="true"']);
    expect(probeBtn).not.toMatch(/\sdisabled=/);

    const saving = rcf(settings, snapshot, undefined, { pending: "save" });
    has(saving, [], ["正在测试连接"]);
    expect(saving.match(/<button\b[^>]*aria-label="测试连接"[^>]*>/)?.[0]).toContain("disabled");
    for (const f of rcf(settings, snapshot, undefined, { connected: false }).match(/<input\b[^>]*>/g) ?? []) expect(f).toContain("disabled");
  });

  it("keeps equally named reusable memory connections distinguishable", () => {
    const choices = msm.kuloMemoryConnections(settings, catalog.map(p => ({ ...p, name: "共享连接" })));
    eq(choices.map(c => [c.id, c.label]), [["api-vertex", "共享连接 · api-vertex"], ["openai-codex", "共享连接 · openai-codex"]]);
  });

  it("collapses ONNX disclosure with summary and auto-expands on custom config or errors", () => {
    eq(msm.kuloMemoryConnections(settings, catalog).map((c) => c.id), ["api-vertex", "openai-codex"]);
    const defDraft = msm.initialMemoryModelsDraft(undefined, settings, catalog);
    mo(defDraft, { provider: "kulo", connectionId: "api-vertex", model: "gemini-3.8-flash", embeddingsProvider: "onnx", rerankerProvider: "onnx" });
    has(rcf(settings, snapshot, undefined, { providers: catalog, modelsDraft: defDraft }), [
      "理解模型来源", "Google Vertex AI", "gemini-3.8-flash", "向量与重排模型",
      "本机 ONNX / intfloat/multilingual-e5-small (384d) · 本机 ONNX / hindsight-ai/hs-rerank-1",
      'aria-expanded="false"', "向量模型（Embedding）", "重排模型（Rerank）",
    ]);

    for (const [label, patch, extra] of [
      ["remote embeddings", { embeddingsProvider: "openai" as const, embeddingsModel: "text-embedding-3-large" }, {}],
      ["remote reranker", { rerankerProvider: "siliconflow" as const, rerankerModel: "BAAI/bge-reranker-v2-m3" }, {}],
      ["custom ONNX model", { embeddingsModel: "BAAI/bge-m3", embeddingsDimensions: "1024" }, {}],
      ["validation error", {}, { modelsError: "请填写 TEI 向量服务地址。" }],
    ] as const) {
      expect(rcf(settings, snapshot, undefined, { providers: catalog, modelsDraft: { ...defDraft, ...patch }, ...extra }), label)
        .toContain('aria-expanded="true"');
    }

    eq(msm.buildMemoryModelsPayload({
      ...defDraft, connectionId: "openai-codex", model: "gpt-5.4",
      embeddingsProvider: "openai", embeddingsModel: "text-embedding-3-large",
      embeddingsBaseUrl: "https://embed.example/v1", embeddingsDimensions: "1536",
      rerankerProvider: "siliconflow", rerankerModel: "BAAI/bge-reranker-v2-m3", rerankerBaseUrl: "https://api.siliconflow.cn/v1",
    }), {
      model: { provider: "kulo", connectionId: "openai-codex", model: "gpt-5.4" },
      embeddings: { provider: "openai", model: "text-embedding-3-large", baseUrl: "https://embed.example/v1", dimensions: 1536 },
      reranker: { provider: "siliconflow", model: "BAAI/bge-reranker-v2-m3", baseUrl: "https://api.siliconflow.cn/v1" },
    });
  });

  it("prepares requests without secrets, validates URLs, builds prefill prompts", () => {
    const req = msd.createMemoryServiceRequest(draft, "tab-a", 3, "command-1");
    eq(req, {
      commandId: "command-1", clientId: "tab-a", expectedRevision: 3, operation: "deploy",
      model: { provider: "openai", model: "configured-model", baseUrl: "https://models.example/v1", connectionId: "api-existing" },
      embeddings: { provider: "onnx", model: "intfloat/multilingual-e5-small", dimensions: 384 },
      reranker: { provider: "onnx", model: "hindsight-ai/hs-rerank-1" },
    });
    expect(Object.keys(req)).not.toContain("secret");
    thr(() => msd.createMemoryServiceRequest({ ...draft, baseUrl: "https://user:pw@models.example" }, "tab-a", 3), "不能包含凭据");

    const vertexS = memS({}, {
      gatewayDisabled: true, defaultProvider: "api-vertex", defaultModel: "gemini-3.8-flash",
      customProviders: [{
        id: "api-vertex", name: "Google Vertex AI", api: "google-vertex", baseUrl: "https://aiplatform.googleapis.com",
        vertexProject: "p", vertexLocation: "global", models: [{ id: "gemini-3.8-flash" }],
      }],
    });
    const autoDraft = msd.initialMemoryServiceDraft("deploy", snapshot, vertexS);
    mo(autoDraft, { connectionId: "api-vertex", provider: "kulo", model: "gemini-3.8-flash" });
    const emptyForm = ssr(<msd.MemoryServiceForm draft={{ ...autoDraft, model: "" }}
      snapshot={snapshot} settings={vertexS} busy={false} onChange={noop} onCancel={noop} onSubmit={noop} />);
    const selectVals = [...emptyForm.matchAll(/<span\b[^>]*data-slot="select-value"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => m[1]);
    expect(selectVals).toContain("未选择");
    expect(selectVals.join(" ")).not.toContain("gemini-3.8-flash");

    const conns = msm.kuloMemoryConnections(settings, catalog);
    const customModelDraft = {
      ...msm.initialMemoryModelsDraft(undefined, settings, catalog),
      embeddingsModel: "BAAI/bge-m3", embeddingsDimensions: "1024", rerankerModel: "BAAI/bge-reranker-v2-m3",
    };
    const deployPrompt = msm.buildMemoryServicePrefillPrompt({
      operation: "deploy", deviceName: "Macmini.local", draft: customModelDraft, connections: conns,
    });
    has(deployPrompt, [
      "Macmini.local", "Google Vertex AI", "provider: kulo, connectionId: api-vertex",
      "BAAI/bge-m3", "dimensions: 1024", "onnx-community/bge-reranker-v2-m3-ONNX", "待我确认后执行",
    ]);
    mo(msm.initialMemoryModelsDraft({
      embeddings: { provider: "onnx", model: "BAAI/bge-small-zh-v1.5", dimensions: 512 },
      reranker: { provider: "onnx", model: "BAAI/bge-reranker-v2-m3" },
    }, settings, catalog), { embeddingsModel: "Xenova/bge-small-zh-v1.5", rerankerModel: "onnx-community/bge-reranker-v2-m3-ONNX" });
    has(msm.buildMemoryServicePrefillPrompt({
      operation: "deploy", retry: true, deviceName: "Macmini.local", draft: customModelDraft, connections: conns,
    }), ["重新"]);
    has(msm.buildMemoryServicePrefillPrompt({
      operation: "configure", deviceName: "Macmini.local",
      draft: { ...customModelDraft, rerankerProvider: "rrf", rerankerModel: "" }, connections: conns,
    }), ["provider: rrf"]);
    msm.requestMemoryAssistantPrefill(deployPrompt);
    is(msm.takeMemoryAssistantPrefill(), deployPrompt);
    is(msm.takeMemoryAssistantPrefill(), null);
  });

  it("submits credentials, masks keys, reconciles revisions, separates toggles", async () => {
    const editor = msp.memoryConnectionEditor(settings.blocks.memory);
    const privReq = msp.createMemoryConnectionRequest({
      ...editor.draft, enabled: true, accessMode: "private-only", endpoint: "https://memory.example",
      endpoints: ["https://backup.example", ""], routerApiKey: "priv-key", workerApiKey: "unused-key",
    }, 3);
    eq(privReq.connection, { endpoint: "https://memory.example", endpoints: ["https://backup.example"], accessMode: "private-only", banks: baseConn.banks });
    eq([privReq.routerApiKey, privReq.workerApiKey], ["priv-key", undefined]);

    const saved = memS({ hasRouterApiKey: true, hasWorkerApiKey: true });
    Object.assign(saved.blocks.memory.value, { routerApiKey: "stored-r", workerApiKey: "stored-w" });
    has(rcf(saved), ["已保存，留空保留"], ["stored-r"]);
    is(msp.createMemoryConnectionRequest({ ...msp.memoryConnectionEditor(saved.blocks.memory).draft, clearRouterApiKey: true }, 1).clearRouterApiKey, true);

    const editing = { ...editor, draft: { ...editor.draft, endpoint: "https://draft.example", routerApiKey: "draft-key" } };
    const toggle = vi.spyOn(kuloRest, "setMemoryEnabled").mockResolvedValue({ ...snapshot, revision: 2, connection: { ...baseConn, enabled: true } });
    const knowledge = vi.spyOn(kuloRest, "setMemoryKnowledgeGuidance")
      .mockResolvedValue({ ...snapshot, revision: 2, connection: { ...baseConn, enabled: true, knowledgeGuidanceEnabled: true } });
    const enabledRes = await msp.setSavedMemoryEnabled(settings.blocks.memory, true);
    expect(toggle).toHaveBeenCalledExactlyOnceWith({ enabled: true, expectedRevision: 1 });
    await msp.setSavedMemoryKnowledgeGuidance(settings.blocks.memory, true);
    expect(knowledge).toHaveBeenCalledExactlyOnceWith({ enabled: true, expectedRevision: 1 });

    const acked = msp.acknowledgeMemoryEnabled(editing, { ...settings.blocks.memory, revision: enabledRes.revision, value: enabledRes.connection }, 1);
    mo(acked, { revision: 2, conflict: false, draft: { ...editing.draft, enabled: true } });
    is(msp.memoryConnectionDirty(acked), true);
    mo(msp.reconcileMemoryConnection(editing, { ...settings.blocks.memory, revision: 2, value: { ...baseConn, enabled: true } }),
      { revision: 1, conflict: true });
    is(msp.reconcileMemoryConnection(editor, { ...settings.blocks.memory, revision: 2, value: { ...baseConn, endpoint: "http://127.0.0.1:18888" } })
      .draft.endpoint, "http://127.0.0.1:18888");
  });

  it("guards job decisions, secrets, install phases, built-in memory & IdentityModule", async () => {
    const decide = vi.spyOn(kuloRest, "decideMemoryService").mockResolvedValue(snapshot);
    await rej(msd.decideMemoryServiceJob(job, "tab-b", "confirm"), "发起操作的窗口");
    for (const s of ["awaiting-input", "running", "succeeded", "rejected"] as const) {
      await rej(msd.decideMemoryServiceJob({ ...job, status: s }, "tab-a", "confirm"), "已经处理");
    }
    await msd.decideMemoryServiceJob(job, "tab-a", "confirm");
    await msd.decideMemoryServiceJob({ ...job, status: "failed" }, "tab-a", "confirm");
    await msd.decideMemoryServiceJob({ ...job, id: "f1", status: "failed" }, "tab-a", "reject");
    expect(decide).toHaveBeenCalledTimes(3);

    const submit = vi.spyOn(kuloRest, "submitMemoryServiceInput").mockResolvedValue(snapshot);
    await rej(msd.submitMemoryServiceSecret(input, "tab-b", "val"), "发起配置的窗口");
    await rej(msd.submitMemoryServiceSecret({ ...input, expiresAt: 0 }, "tab-a", "val"), "失效");
    await msd.submitMemoryServiceSecret(input, "tab-a", "val");
    expect(submit).toHaveBeenCalledExactlyOnceWith(input.id, { clientId: "tab-a", secret: "val" });

    has(ssr(<msd.MemoryServiceJobCard job={job} inputs={[]} clientId="tab-a" connected onChanged={noop} />), ["确认部署"], ["所选模型服务将处理记忆内容"]);
    const secretHtml = ssr(
      <msd.MemoryServiceJobCard job={{ ...job, status: "awaiting-input" }} clientId="tab-a" connected onChanged={noop}
        inputs={[{ ...input, id: "i-emb", field: "embeddingsApiKey", label: "向量模型 API Key" }, { ...input, id: "i-rr", field: "rerankerApiKey", label: "重排模型 API Key" }]} />,
    );
    cnt(secretHtml, /type="password"/g, 2);
    has(secretHtml, ['autoComplete="new-password"']);

    has(rcf(settings, { ...snapshot, installed: true, running: true, phase: "ready", version: "1.3.1", model: job.model }), ["运行中 · 1.3.1"]);
    has(rcf(settings, { ...snapshot, phase: "failed", model: job.model }), ["部署失败", "清理未完成安装"], ["配置本机模型"]);
    for (const op of ["deploy", "configure", "uninstall"] as const) is(msm.isMemoryDialogueOperation(op), true);
    for (const op of ["connect", "disconnect", "check"] as const) is(msm.isMemoryDialogueOperation(op), false);
    eq(msd.visibleMemoryDialogueJobs([{ ...job, id: "j1", status: "rejected" }, { ...job, id: "j2", status: "succeeded" }], "tab-a"), []);
    eq(msd.visibleMemoryDialogueJobs([{ ...job, id: "j2", status: "succeeded" }], "tab-a", new Set(["j2"])).map((j) => j.id), ["j2"]);

    const activeSt: P.BuiltinMemoryStateView = {
      enabled: true, revision: 1, clearTargetEpoch: 0, appliedClearEpoch: 0, engineEpoch: 1, clearedAt: null, supersededByHindsight: false,
    };
    const built = ssr(<BuiltinMemorySection connected initialState={activeSt} />);
    has(built, ["启用内置记忆", "选择旧对话", "历史摘要", "选择话题", "清空内置记忆"]);
    cnt(built, /role="switch"/g, 1);
    cnt(built, /<button\b/g, 3);
    for (const state of [{ ...activeSt, enabled: false }, { ...activeSt, blocked: true }]) {
      has(ssr(<BuiltinMemorySection connected initialState={state} />), [], ["选择旧对话", "历史摘要", "选择话题"]);
    }
    has(ssr(<BuiltinMemorySection connected={false} initialState={activeSt} />), [], ["选择旧对话", "选择话题"]);
    has(ssr(<BuiltinMemorySection connected initialState={{ ...activeSt, blocked: true, replicaPaused: true }} />),
      ["备机接管后无法核对最新授权", "清空内置记忆"], ["选择旧对话", "选择话题"]);
    const takeover = ssr(<BuiltinMemorySection connected hindsightEnabled initialState={{ ...activeSt, supersededByHindsight: true }} />);
    has(takeover, ["由 Hindsight 接管"], ["选择旧对话", "选择话题"]);
    expect(takeover.match(/<input\b[^>]*role="switch"[^>]*>/)?.[0]).toContain("disabled");
    const failover = ssr(<BuiltinMemorySection connected hindsightEnabled initialState={activeSt} />);
    has(failover, [], ["由 Hindsight 接管"]);
    expect(failover.match(/<input\b[^>]*role="switch"[^>]*>/)?.[0]).not.toContain("disabled");
    const loadingHtml = ssr(<BuiltinMemorySection connected />);
    has(loadingHtml, [], ["已启用"]);
    expect(loadingHtml.match(/<button\b[^>]*>清空内置记忆<\/button>/)?.[0]).toContain("disabled");

    has(ssr(<msp.MemoryServicePanel settings={memS({ value: { ...baseConn, enabled: false } })} onSettingsUpdated={noop} />),
      ['aria-expanded="false"']);
    const expanded = ssr(<msp.MemoryServicePanel settings={memS({ value: { ...baseConn, enabled: true } })} onSettingsUpdated={noop} />);
    has(expanded, ['aria-expanded="true"']);
    expect(expanded).toMatch(/<h3\b[^>]*>长期记忆<\/h3>/);

    const idHtml = ssr(<IdentityModule settings={memS({
      hasRouterApiKey: true, hasWorkerApiKey: true, value: { ...baseConn, endpoints: ["https://b1.example", "https://b2.example"] },
    })} onSettingsUpdated={noop} />);
    has(idHtml, ["身份约定", "协作关系", "长期记忆", "近期工作", "备用地址 1", "备用地址 2"], ["工作台名称"]);
    cnt(idHtml, /data-inert="true"/g, 3);
    has(idHtml, [], ["自动更新协作关系", "更新间隔"]);
  });
});
