import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import * as fx from "../../../test/helpers/fixtures";
import { cnt, has, ssr } from "../../../test/helpers/ssr-harness";
import { AgentsModule } from "./agents-module";
import { CollaborationContext } from "../collaboration/context";
import { BuiltinMemorySection, MemorySettingsPanel } from "./builtin-memory-section";
import * as card from "./external-agent-connect-card";
import { ExternalClientsList, ExternalClientsModule } from "./external-agents-list";
import { IdentityModule } from "./identity-module";
import { advanceSettingsAssistantPageScope, getSettingsAssistantShortcuts } from "./settings-assistant-actions";
import { SETTINGS_MODULES } from "./settings-helpers";

const { eq, is, len, makeEnvNode, makeRole, makeSettings, mo, noop } = fx;
afterEach(() => vi.restoreAllMocks());

describe("external agents, connect cards, and Agent settings", () => {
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
    members: Array<Pick<P.WorkspaceAgent, "id" | "name" | "assistant">> = [],
    envs?: P.EnvNodeDescriptor[],
    actions = false,
  ) => ssr(
    <ExternalClientsList clients={clients} members={members} envs={envs}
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
    has(ssr(<AgentsModule settings={extSettings} envs={[device]} />),
      ["新建 Agent"], ["运行设置", "第三方 Agent", "角色预设"]);
    has(ssr(<ExternalClientsModule settings={extSettings} envs={[device]} onSettingsUpdated={vi.fn()} />),
      ["第三方 Agent", "Codex @ 开发电脑"]);

    const d1 = dev("mac", "MacMini"), d2 = dev("book", "Macbook");
    const scan = mkScan([d1, d2], [
      cand("codex", "Codex", d1, { version: "0.9.1" }),
      cand("claude-code", "Claude Code", d2, { version: "1.2.0" }),
      cand("antigravity", "Antigravity", d1, { alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: true, version: "2.0.0" }),
      cand("dsh", "DeepSeek Harness", d1, { installed: false }),
    ]);
    has(rc("client", { initialScan: scan }), [
      "连接 Agent 客户端", "设备", "MacMini", "外部 Agent", "Codex", "Antigravity", "已连接", "重新扫描",
    ], ['data-key="claude-code"', "0.9.1", "全部连接", "未检测到：", 'data-key="dsh"']);
    has(rc("personal"), ["连接 Personal Agent", "Grok Bot", "实验", "本机调试地址", "Bot 名称", "检查并保存"],
      ["ChatGPT Dots", "Meta Muse", "暂未开放"]);

    const authScan = mkScan([d1], [
      cand("claude-code", "Claude Code", d1, { authenticated: false, version: "2.1.0" }),
      cand("antigravity", "Antigravity", d1, {
        authenticated: null, alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: false, version: "1.5.5",
      }),
    ]);
    has(rc("client", { initialScan: authScan }), ["Claude Code", "未登录", "待验证", "手动指定客户端路径"], ["claude auth login"]);

    const prioScan = mkScan([macMini, macbook], [
      cand("codex", "Codex", macMini, { version: "0.171.0" }),
      cand("grok", "Grok Build", macbook, { authenticated: false, version: "1.0.92" }),
      ...(["cursor", "opencode", "gemini-cli", "kiro"] as const).map((k, i) =>
        cand(k, ["Cursor Agent", "OpenCode", "Gemini CLI", "Kiro CLI"][i]!, macbook, { installed: false })),
    ]);
    has(rc("client", { currentDeviceId: "macbook", envs: [macMini, macbook], initialScan: prioScan }),
      ["Macbook", "Grok Build", "未登录"], ['data-key="codex"', 'data-key="cursor"', "等 4 项"]);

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
    has(rl(derived, [], [macbook]), ["Kimi Code @ Macbook"]);
    eq(card.parseAcpArgsInput('acp --profile "my profile" --fast'), ["acp", "--profile", "my profile", "--fast"]);
  });

  it("distinguishes identically named devices and clients during setup and in the connected client list", () => {
    const other = dev("studio", device.name);
    const envs = [device, other];
    const clients = [codexClient, { ...codexClient, id: "codex:studio", envId: "studio" }];
    const initialScan = mkScan(envs, envs.map((d) => cand("codex", "Codex", d)));
    const chooser = rc("client", { initialScan, envs });
    has(chooser, ["开发电脑 · mac", "开发电脑 · studio"]);
    cnt(chooser, /role="option"/g, 1);
    const names = ["Codex @ 开发电脑 · codex:mac", "Codex @ 开发电脑 · codex:studio"];
    has(rl(clients, [], envs, true), names);
    const settings = sFix({ blocks: { roles: { revision: 1, value: { [extRole0.id]: extRole0 } } },
      externalClients: Object.fromEntries(clients.map((c) => [c.id, c])) });
    has(ssr(<ExternalClientsModule settings={settings} envs={envs} onSettingsUpdated={noop} />), names, [extRole0.label]);
    const acp = ["alpha", "beta"].map((agentRef) => ({
      ...codexClient, kind: "acp" as const, id: `acp:mac:${agentRef}`, label: "Kimi", agentRef,
    }));
    has(rl(acp, [], [device]), ["Kimi @ 开发电脑 · acp:mac:alpha", "Kimi @ 开发电脑 · acp:mac:beta"]);

    // Multiple named non-ACP instances render their custom names distinctly and support "再添一个"
    const namedCodex: P.ExternalClientConnection[] = [
      { ...codexClient, id: "codex:mac", label: "个人 Codex" },
      { ...codexClient, id: "codex:mac:2", agentRef: "2", label: "工作 Codex" },
    ];
    has(rl(namedCodex, [], [device], true), ["个人 Codex @ 开发电脑", "工作 Codex @ 开发电脑"]);
    const connectedScan = mkScan([device], [
      cand("codex", "Codex", device, { alreadyConnected: true, connectedClientId: "codex:mac", connectedVerified: true, version: "1.0" }),
    ]);
    has(rc("client", { initialScan: connectedScan }), ["已连接", "手动指定客户端路径"], ["再添一个"]);
  });

  it("renders ExternalClientsList/Module summaries and all client statuses", () => {
    const members = ["Coder", "Designer"].map(name => ({
      id: name, name, assistant: { defaultModel: "", thinkingLevel: "off" as const,
        mainBrain: { provider: P.mainBrainProviderId("codex"), modelId: "test", clientId: codexClient.id, thinkingLevel: "off" as const } },
    }));
    const hermesClient: P.ExternalClientConnection = {
      id: "hermes:mac", kind: "hermes", envId: "mac", version: "0.4.0", verifiedAt: 123, updatedAt: 123, models: [],
    };
    const openclawClient: P.ExternalClientConnection = {
      id: "openclaw:mac", kind: "openclaw", envId: "mac", updatedAt: 123, models: [],
    };
    has(rl([codexClient], members, [device], true),
      ["Codex @ 开发电脑", "已连接", "刷新模型", "2 个模型", "2 个智能体使用", 'aria-label="Codex @ 开发电脑连接操作"']);
    has(rl([hermesClient, openclawClient], [], [device], true), [
      "Hermes Agent @ 开发电脑", "OpenClaw @ 开发电脑", "已连接", "待验证", "验证连接",
    ]);
    has(rl([]), ["暂无已连接的第三方 Agent"]);
    has(rl([{ ...codexClient, verifiedAt: undefined }], [], [device], true), ["验证连接"]);
    has(ssr(<ExternalClientsModule settings={sFix()} envs={[device]} onSettingsUpdated={vi.fn()} />), ["第三方 Agent", "连接客户端"]);

    const hermesScan = mkScan([device], [
      cand("hermes", "Hermes Agent", device, { version: "0.4.0" }),
      cand("openclaw", "OpenClaw", device, { alreadyConnected: true, connectedVerified: true, version: "1.0.0" }),
    ]);
    has(rc("client", { initialScan: hermesScan }), ['data-key="hermes"', 'data-key="openclaw"', "已连接"], ["0.4.0"]);

    for (const [client, envs, status] of [
      [{ ...codexClient, verifiedAt: undefined }, undefined, "待验证"],
      [codexClient, [dev("mac", "开发电脑", false)], "设备离线"],
      [{ ...codexClient, id: "grok-bot:mac", kind: "grok-bot" as const, experimental: true, verifiedAt: undefined }, undefined, "实验"],
      [{ ...codexClient, id: "dots:mac", kind: "dots" as const, verifiedAt: undefined }, undefined, "待支持"],
      [{ ...codexClient, id: "muse:mac", kind: "muse" as const, verifiedAt: undefined }, undefined, "待支持"],
    ] as const) has(rl([client], [], envs ? [...envs] : undefined), [status]);
  });

  it("keeps the Agent settings entry independent of legacy role presets", () => {
    const persisted = sFix({ blocks: { roles: { revision: 8, value: { [extRole0.id]: extRole0 } } } });
    const agent = { id: "writer", name: "Writer", topicId: "writer-chat", revision: 1, instructions: "", memory: "" };
    const team = { agents: [agent], available: true, editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(), reload: vi.fn() };
    has(ssr(<CollaborationContext.Provider value={team}><AgentsModule settings={persisted} envs={[device]} /></CollaborationContext.Provider>),
      ["新建 Agent", "Writer", "设置 Writer", "未选择"],
      [extRole0.label, "智能体配置", "只读模式", "恢复默认"]);
    has(ssr(<ExternalClientsModule settings={persisted} envs={[device]} onSettingsUpdated={noop} />),
      ["暂无已连接的第三方 Agent"], ["Codex @ 开发电脑"]);
    const titles = SETTINGS_MODULES.map((m) => m.title);
    len(titles.filter((t) => t === "智能体"), 1);
    expect(titles).not.toContain("并发与运行");
    expect(titles).not.toContain("Worker 配置");
  });
});

describe("built-in memory settings and IdentityModule", () => {
  it("renders built-in memory controls, failover/loading states, MemorySettingsPanel & IdentityModule", () => {
    const activeSt: P.BuiltinMemoryStateView = {
      enabled: true, revision: 1, clearTargetEpoch: 0, appliedClearEpoch: 0, engineEpoch: 1, clearedAt: null,
    };
    const built = ssr(<BuiltinMemorySection connected initialState={activeSt} />);
    has(built, ["启用记忆", "跨话题检索历史对话", "RawRAG", "清除记忆"], ["历史摘要", "选择话题", "选择旧对话", "Hindsight"]);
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
      ["备机接管后无法核对最新授权", "清除记忆"], ["跨话题检索历史对话", "选择旧对话", "选择话题"]);
    const loadingHtml = ssr(<BuiltinMemorySection connected />);
    has(loadingHtml, [], ["已启用"]);
    expect(loadingHtml.match(/<button\b[^>]*>清除记忆<\/button>/)?.[0]).toContain("disabled");

    const panelHtml = ssr(<MemorySettingsPanel connected initialState={activeSt} />);
    has(panelHtml, ["记忆选项", "启用记忆", "清除记忆"], ["长期偏好", "还没有保存的偏好", "Hindsight"]);

    const idHtml = ssr(<IdentityModule settings={makeSettings()} onSettingsUpdated={noop} />);
    has(idHtml, ["身份约定", "协作关系", "主动提醒偏好", "长期记忆", "近期工作", "记忆选项"], ["工作台名称", "Hindsight"]);
    cnt(idHtml, /data-inert="true"/g, 4);
    has(idHtml, [], ["自动更新协作关系", "更新间隔"]);
  });
});
