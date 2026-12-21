import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import * as fx from "../../../test/helpers/fixtures";
import { cnt, has, ssr } from "../../../test/helpers/ssr-harness";
import { kuloRest } from "../../kulo-api";
import { setLanguage } from "../../kulo-i18n";
import { AgentPresetFields, applyEscalationModelChange, applyExternalModelChange } from "./agent-preset-fields";
import { AgentsModule } from "./agents-module";
import { BuiltinMemorySection, MemorySettingsPanel } from "./builtin-memory-section";
import * as card from "./external-agent-connect-card";
import { ExternalClientsList, ExternalClientsModule } from "./external-agents-list";
import { IdentityModule } from "./identity-module";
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
    const extSettings = sFix({ externalClients: { [codexClient.id]: codexClient } });
    has(ssr(<AgentsModule settings={extSettings} envs={[device]} onSettingsUpdated={vi.fn()} />),
      ["角色预设", "运行设置"], ["第三方 Agent"]);
    has(ssr(<ExternalClientsModule settings={extSettings} envs={[device]} onSettingsUpdated={vi.fn()} />),
      ["第三方 Agent", "Codex @ 开发电脑"]);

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

    // Multiple named non-ACP instances render their custom names distinctly and support "再添一个"
    const namedCodex: P.ExternalClientConnection[] = [
      { ...codexClient, id: "codex:mac", label: "个人 Codex" },
      { ...codexClient, id: "codex:mac:2", agentRef: "2", label: "工作 Codex" },
    ];
    has(rl(namedCodex, {}, [device], true), ["个人 Codex @ 开发电脑", "工作 Codex @ 开发电脑"]);
    const connectedScan = mkScan([device], [
      cand("codex", "Codex", device, { alreadyConnected: true, connectedClientId: "codex:mac", connectedVerified: true, version: "1.0" }),
    ]);
    has(rc("client", { initialScan: connectedScan }), ["已连接", "再添一个"]);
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

describe("built-in memory settings and IdentityModule", () => {
  it("renders built-in memory controls, failover/loading states, MemorySettingsPanel & IdentityModule", () => {
    const activeSt: P.BuiltinMemoryStateView = {
      enabled: true, revision: 1, clearTargetEpoch: 0, appliedClearEpoch: 0, engineEpoch: 1, clearedAt: null,
    };
    const built = ssr(<BuiltinMemorySection connected initialState={activeSt} />);
    has(built, ["启用内置记忆", "跨话题检索历史对话", "RawRAG", "清空内置记忆"], ["历史摘要", "选择话题", "选择旧对话", "Hindsight"]);
    cnt(built, /role="switch"/g, 3);
    cnt(built, /<button\b/g, 1);
    const enabledRawRag: P.RawRagStateView = {
      config: {
        enabled: true, revision: 2,
        embedding: { source: "local", presetId: "local-qwen3-embedding-4b" },
        rerank: { source: "local", presetId: "local-qwen3-reranker-0.6b" },
      },
      status: {
        active: false, degradedReason: "下载本机 Embedding 模型后启用向量检索，当前使用全文检索",
        engine: { available: true, backend: "metal", tag: "b13563" },
        embedding: { state: "unprepared", totalBytes: 2_496_703_776 },
        rerank: { state: "unprepared", totalBytes: 639_153_184 },
        indexing: { pending: false, indexedChunks: 0, totalChunks: 0, indexedMemories: 0, totalMemories: 0 },
      },
      localPresets: {
        embedding: [
          { id: "local-qwen3-embedding-4b", label: "Qwen3-Embedding-4B", tier: "high", sizeMb: 2381, bytes: 2_496_703_776, dim: 1024, state: "unprepared" },
          { id: "local-qwen3-embedding-0.6b", label: "Qwen3-Embedding-0.6B", tier: "standard", sizeMb: 610, bytes: 639_150_592, dim: 1024, state: "unprepared" },
        ],
        rerank: [
          { id: "local-qwen3-reranker-0.6b", label: "Qwen3-Reranker-0.6B", tier: "standard", sizeMb: 610, bytes: 639_153_184, state: "unprepared" },
          { id: "local-qwen3-reranker-4b", label: "Qwen3-Reranker-4B", tier: "high", sizeMb: 2381, bytes: 2_496_717_440, state: "unprepared" },
        ],
      },
      legacyModels: [{ id: "local-e5-small", label: "multilingual-e5-small (旧版)", bytes: 135_390_915, sizeMb: 129 }],
    };
    const withRawRag = ssr(<BuiltinMemorySection connected settings={makeSettings()} initialState={activeSt} initialRawRag={enabledRawRag} />);
    has(withRawRag, ["RawRAG", "未就绪", "Embedding 模型", "Rerank 模型", "下载模型", "管理模型", "旧版缓存"], ["Hindsight", "回退全文"]);

    // Embedding ready + Rerank unprepared shows "未启用重排" instead of false "回退全文"
    const partialRawRag: P.RawRagStateView = {
      ...enabledRawRag,
      status: {
        ...enabledRawRag.status,
        active: true,
        degradedReason: "下载本机 Rerank 模型后启用精排，当前使用向量与全文混合检索",
        embedding: { state: "ready", dim: 1024 },
      },
    };
    has(ssr(<BuiltinMemorySection connected settings={makeSettings()} initialState={activeSt} initialRawRag={partialRawRag} />),
      ["未启用重排"], ["回退全文"]);

    // Even when RawRAG is disabled, cached legacy models remain visible for cleanup
    const offWithLegacy: P.RawRagStateView = {
      ...enabledRawRag,
      config: { ...enabledRawRag.config, enabled: false },
      status: { ...enabledRawRag.status, degradedReason: undefined },
    };
    has(ssr(<BuiltinMemorySection connected settings={makeSettings()} initialState={activeSt} initialRawRag={offWithLegacy} />),
      ["本机模型缓存", "管理模型", "旧版模型"], ["Embedding 模型"]);
    for (const state of [{ ...activeSt, enabled: false }, { ...activeSt, blocked: true }]) {
      has(ssr(<BuiltinMemorySection connected initialState={state} />), [], ["跨话题检索历史对话", "RawRAG", "选择旧对话", "历史摘要", "选择话题"]);
    }
    has(ssr(<BuiltinMemorySection connected={false} initialState={activeSt} />), [], ["跨话题检索历史对话", "RawRAG", "选择旧对话", "选择话题"]);
    has(ssr(<BuiltinMemorySection connected initialState={{ ...activeSt, blocked: true, replicaPaused: true }} />),
      ["备机接管后无法核对最新授权", "清空内置记忆"], ["跨话题检索历史对话", "选择旧对话", "选择话题"]);
    const loadingHtml = ssr(<BuiltinMemorySection connected />);
    has(loadingHtml, [], ["已启用"]);
    expect(loadingHtml.match(/<button\b[^>]*>清空内置记忆<\/button>/)?.[0]).toContain("disabled");

    const panelHtml = ssr(<MemorySettingsPanel connected initialState={activeSt} />);
    has(panelHtml, ["内置记忆", "启用内置记忆", "清空内置记忆"], ["长期偏好", "还没有保存的偏好", "Hindsight"]);

    const idHtml = ssr(<IdentityModule settings={makeSettings()} onSettingsUpdated={noop} />);
    has(idHtml, ["身份约定", "协作关系", "长期记忆", "近期工作", "内置记忆"], ["工作台名称", "Hindsight"]);
    cnt(idHtml, /data-inert="true"/g, 3);
    has(idHtml, [], ["自动更新协作关系", "更新间隔"]);
  });
});
