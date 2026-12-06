import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  defaultRolePresets, type EnvNodeDescriptor, type ExternalAgentScanCandidate,
  type ExternalAgentScanResult, type ExternalClientConnection, type RolePreset,
} from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { AgentsModule } from "./agents-module";
import { AgentPresetFields } from "./agent-preset-fields";
import { ExternalClientsList, ExternalClientsModule } from "./external-agents-list";
import {
  ExternalAgentConnectCard, formatMissingExternalAgentLabels,
  parseAcpArgsInput, partitionExternalAgentScan,
} from "./external-agent-connect-card";
import { deriveExternalClients, internalAgentPresets, switchRoleEngine, withExternalAgentPresets } from "./external-agents-view";
import { advanceSettingsAssistantPageScope } from "./settings-assistant-page-scope";
import { getSettingsAssistantShortcuts } from "./settings-assistant-actions";
import { WorkersModule } from "./workers-module";

const device = { id: "mac", name: "开发电脑", online: true } as EnvNodeDescriptor;
const mkRole = (id: string, label: string, extra: Partial<RolePreset> = {}): RolePreset => ({
  id, label, whenToUse: "负责任务", prompt: "执行任务。", enabled: true,
  externalClientId: "codex:mac", external: { kind: "codex", envId: "mac", version: "1.0", verifiedAt: 123 }, ...extra,
});
const external = mkRole("codex-architect", "Codex 架构师", { modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast" });
const externalTester = mkRole("codex-tester", "Codex 测试员", { modelId: "sol", thinkingLevel: "medium" });
const codexClient: ExternalClientConnection = {
  id: "codex:mac", kind: "codex", envId: "mac", version: "1.0", verifiedAt: 123, updatedAt: 123,
  models: [
    { id: "astra", name: "Astra", efforts: ["low", "medium", "high"], serviceTiers: [{ id: "fast", name: "Fast" }, { id: "ultrafast", name: "Ultra Fast" }], isDefault: true },
    { id: "sol", name: "Sol", efforts: ["low", "medium"] },
  ],
};
const cand = (
  kind: ExternalAgentScanCandidate["kind"], label: string, envId: string, envName: string,
  extra: Partial<ExternalAgentScanCandidate> = {},
): ExternalAgentScanCandidate => ({
  kind, label, status: "supported", envId, envName, online: true, installed: true, alreadyConnected: false, ...extra,
});
const baseModel = { ...makeSettings().blocks.model.value, gatewayDisabled: true };
const settingsFixture = (over: Parameters<typeof makeSettings>[0] = {}) => makeSettings({
  ...over,
  blocks: {
    roles: { revision: 1, value: defaultRolePresets() },
    model: { value: baseModel },
    ...over.blocks,
  },
});

describe("external agents in settings", () => {
  it.each([true, false])("offers direct page-scoped agent connection shortcuts without synthetic chat prompts (%s)", (hasModel) => {
    const shortcuts = getSettingsAssistantShortcuts("workers", hasModel, "dark");
    expect(shortcuts).toEqual([
      { id: "connect-agent-client", label: "连接 Agent 客户端", kind: "agent", action: "client" },
      { id: "connect-personal-agent", label: "连接 Personal Agent", kind: "agent", action: "personal" },
    ]);
    for (const page of ["models", "appearance", "connections", "capabilities"] as const) {
      expect(getSettingsAssistantShortcuts(page, hasModel, "dark").some((item) => item.kind === "agent")).toBe(false);
    }
  });

  it("renders three top-level tabs in AgentsModule: Agents, Third-party Agents, and Runtime", () => {
    const html = renderToStaticMarkup(
      <AgentsModule settings={settingsFixture({ externalClients: { [codexClient.id]: codexClient } })} envs={[device]} onSettingsUpdated={vi.fn()} />,
    );
    for (const text of ["智能体", "第三方 Agent", "运行设置", "Codex @ 开发电脑"]) expect(html).toContain(text);
  });

  it("renders direct scanned local client candidates with one-click connect and batch connect controls", () => {
    const scan: ExternalAgentScanResult = {
      scannedAt: 1,
      devices: [{ id: "mac", name: "MacMini", online: true }, { id: "book", name: "Macbook", online: true }],
      candidates: [
        cand("codex", "Codex", "mac", "MacMini", { version: "0.9.1" }),
        cand("claude-code", "Claude Code", "book", "Macbook", { version: "1.2.0" }),
        cand("antigravity", "Antigravity", "mac", "MacMini", { alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: true, version: "2.0.0" }),
        cand("dsh", "DeepSeek Harness", "mac", "MacMini", { installed: false }),
      ],
    };
    const part = partitionExternalAgentScan(scan);
    expect(part.multiDevice).toBe(true);
    expect(part.connectable.map((i) => i.kind)).toEqual(["codex", "claude-code"]);
    expect(part.missingLabels).toEqual(["DeepSeek Harness"]);

    const html = renderToStaticMarkup(<ExternalAgentConnectCard mode="client" clientId="tab-a" connected envs={[device]} initialScan={scan} onClose={vi.fn()} />);
    for (const text of ["连接 Agent 客户端", "Codex", "MacMini · 0.9.1", "Claude Code", "Macbook · 1.2.0", "Antigravity", "已连接", "全部连接（2）", "未检测到：", "DeepSeek Harness"]) {
      expect(html).toContain(text);
    }
  });

  it("renders the direct personal agent card with experimental Grok Bot fields and hides unreleased reserved placeholders", () => {
    const html = renderToStaticMarkup(<ExternalAgentConnectCard mode="personal" clientId="tab-a" connected envs={[device]} onClose={vi.fn()} />);
    for (const text of ["连接 Personal Agent", "Grok Bot", "实验", "本机调试地址", "Bot 名称", "检查并保存"]) expect(html).toContain(text);
    for (const hidden of ["ChatGPT Dots", "Meta Muse", "暂未开放"]) expect(html).not.toContain(hidden);
  });

  it("renders third-party client connections cleanly without duplicating worker lists and surfaces model/usage summary", () => {
    const html = renderToStaticMarkup(
      <ExternalClientsList
        clients={[codexClient]} roles={{ ...defaultRolePresets(), [external.id]: external, [externalTester.id]: externalTester }}
        envs={[device]} onRefreshClient={vi.fn()} onVerifyClient={vi.fn()} onRemoveClient={vi.fn()}
      />,
    );
    for (const value of ["Codex @ 开发电脑", "已连接", "刷新模型", "2 个模型", "2 个智能体使用", 'aria-label="Codex @ 开发电脑连接操作"']) {
      expect(html).toContain(value);
    }
    expect(renderToStaticMarkup(<ExternalClientsList clients={[]} roles={defaultRolePresets()} />)).toContain("暂无已连接的第三方 Agent");
  });

  it("unifies built-in and external-bound workers in WorkersModule with engine, serviceTier, readOnly/allowSubagents, and unambiguous creation placeholders", () => {
    const base = defaultRolePresets();
    const arch: RolePreset = {
      ...base.architect!, modelId: "astra", thinkingLevel: "high", serviceTier: "ultrafast",
      externalClientId: codexClient.id, external: { kind: "codex", envId: "mac", version: "1.0", verifiedAt: 123 },
    };
    const workersHtml = renderToStaticMarkup(
      <WorkersModule
        settings={settingsFixture({ blocks: { roles: { revision: 2, value: { ...base, architect: arch } } }, externalClients: { [codexClient.id]: codexClient } })}
        envs={[device]} onSettingsUpdated={vi.fn()}
      />,
    );
    expect(workersHtml).toContain("架构师");
    expect(workersHtml).toContain("Codex @ 开发电脑 · astra · 高 · Ultra Fast");
    expect(workersHtml).not.toContain("外部客户端");

    const fieldsHtml = renderToStaticMarkup(<AgentPresetFields value={arch} onChange={vi.fn()} externalClients={[codexClient]} envs={[device]} isCreating />);
    for (const text of ["运行引擎", "服务档位", "只读模式", "允许子智能体", "例如：数据分析师", "例如：analyst"]) expect(fieldsHtml).toContain(text);

    const toExt = switchRoleEngine(base.coder!, codexClient);
    expect(toExt).toMatchObject({ externalClientId: codexClient.id, external: { kind: "codex" } });
    expect([toExt.provider, toExt.modelId]).toEqual([undefined, undefined]);
    const back = switchRoleEngine({ ...toExt, modelId: "astra", serviceTier: "fast" }, undefined);
    expect(back.thinkingLevel).toBe("auto");
    expect([back.external, back.externalClientId, back.modelId, back.serviceTier]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it.each([
    [{ ...codexClient, verifiedAt: undefined }, undefined, "待验证"],
    [codexClient, [{ ...device, online: false }], "设备离线"],
    [{ ...codexClient, id: "grok-bot:mac", kind: "grok-bot" as const, experimental: true, verifiedAt: undefined }, undefined, "实验"],
    [{ ...codexClient, id: "dots:mac", kind: "dots" as const, verifiedAt: undefined }, undefined, "待支持"],
    [{ ...codexClient, id: "muse:mac", kind: "muse" as const, verifiedAt: undefined }, undefined, "待支持"],
  ])("keeps client status distinct: %#", (client, envs, status) => {
    expect(renderToStaticMarkup(<ExternalClientsList clients={[client]} roles={{}} envs={envs} />)).toContain(status);
  });

  it("preserves current external configurations when internal settings are edited or reset", () => {
    const defaults = defaultRolePresets();
    const combined = { ...defaults, [external.id]: external, [externalTester.id]: externalTester };
    expect(internalAgentPresets(combined)).toEqual(defaults);
    expect(deriveExternalClients(combined)).toHaveLength(1);
    const merged = withExternalAgentPresets({ ...defaults, coder: { ...defaults.coder!, label: "新的开发者" } }, combined);
    expect(merged[external.id]).toBe(external);
    expect(merged[externalTester.id]).toBe(externalTester);
    expect(merged.coder?.label).toBe("新的开发者");
  });

  it("shows unauthenticated login hints, pending-verify actions, custom path toggle, and connect entry in Third-party Agents tab (U1, U3)", () => {
    const scan: ExternalAgentScanResult = {
      scannedAt: 1, devices: [{ id: "mac", name: "MacBook", online: true }],
      candidates: [
        cand("claude-code", "Claude Code", "mac", "MacBook", { authenticated: false, version: "2.1.0" }),
        cand("antigravity", "Antigravity", "mac", "MacBook", { authenticated: null, alreadyConnected: true, connectedClientId: "antigravity:mac", connectedVerified: false, version: "1.5.5" }),
      ],
    };
    expect(partitionExternalAgentScan(scan).connectable.map((c) => c.kind)).toEqual(["antigravity"]);
    const cardHtml = renderToStaticMarkup(<ExternalAgentConnectCard mode="client" clientId="tab-u3" connected envs={[device]} initialScan={scan} onClose={vi.fn()} />);
    for (const text of ["未登录", "claude auth login", "验证并启用", "手动指定客户端路径"]) expect(cardHtml).toContain(text);

    const listHtml = renderToStaticMarkup(
      <ExternalClientsList clients={[{ ...codexClient, verifiedAt: undefined }]} roles={{}} envs={[device]} onVerifyClient={vi.fn()} onRemoveClient={vi.fn()} />,
    );
    expect(listHtml).toContain("验证连接");
    const modHtml = renderToStaticMarkup(<ExternalClientsModule settings={settingsFixture()} envs={[device]} onSettingsUpdated={vi.fn()} />);
    expect(modHtml).toContain("第三方 Agent");
    expect(modHtml).toContain("连接客户端");
  });

  it("prioritizes currentDeviceId over remote hub local, collapses >3 missing labels, shows Grok Bot desktopAppInstalled chip, and distinguishes custom ACP clients", () => {
    const macbook = { id: "macbook", name: "Macbook", online: true } as EnvNodeDescriptor;
    const scan: ExternalAgentScanResult = {
      scannedAt: 1, devices: [{ id: "local", name: "MacMini", online: true }, { id: "macbook", name: "Macbook", online: true }],
      candidates: [
        cand("codex", "Codex", "local", "MacMini", { version: "0.171.0" }),
        cand("grok", "Grok Build", "macbook", "Macbook", { authenticated: false, version: "1.0.92" }),
        cand("cursor", "Cursor Agent", "macbook", "Macbook", { installed: false }),
        cand("opencode", "OpenCode", "macbook", "Macbook", { installed: false }),
        cand("gemini-cli", "Gemini CLI", "macbook", "Macbook", { installed: false }),
        cand("kiro", "Kiro CLI", "macbook", "Macbook", { installed: false }),
      ],
    };
    const part = partitionExternalAgentScan(scan, "macbook");
    expect(part.onlineDevices.map((i) => i.id)).toEqual(["macbook", "local"]);
    expect(part.installed.map((i) => i.kind)).toEqual(["grok", "codex"]);
    expect(part.missingLabels).toEqual(["Cursor Agent", "OpenCode", "Gemini CLI", "Kiro CLI"]);
    expect(formatMissingExternalAgentLabels(part.missingLabels, (zh) => zh)).toBe("Cursor Agent · OpenCode · Gemini CLI 等 4 项");

    const clientHtml = renderToStaticMarkup(
      <ExternalAgentConnectCard mode="client" clientId="tab-b" connected currentDeviceId="macbook"
        envs={[{ id: "local", name: "MacMini", online: true } as EnvNodeDescriptor, macbook]} initialScan={scan} onClose={vi.fn()} />,
    );
    expect(clientHtml).toContain("grok login");
    expect(clientHtml).toContain("等 4 项");

    const personalScan: ExternalAgentScanResult = {
      scannedAt: 1, devices: [{ id: "macbook", name: "Macbook", online: true }],
      candidates: [cand("grok-bot", "Grok Bot", "macbook", "Macbook", { status: "experimental", installed: false, desktopAppInstalled: true, version: "1.1.0" })],
    };
    const personalHtml = renderToStaticMarkup(
      <ExternalAgentConnectCard mode="personal" clientId="tab-p" connected currentDeviceId="macbook" envs={[macbook]} initialScan={personalScan} onClose={vi.fn()} />,
    );
    expect(personalHtml).toContain("已安装 1.1.0");

    const kimi = mkRole("kimi-code", "Kimi Code", {
      externalClientId: "acp:macbook:kimi-code",
      external: { kind: "acp", envId: "macbook", agentRef: "kimi-code", executable: "/usr/local/bin/kimi-code", acpArgs: ["acp"], verifiedAt: 10 },
    });
    const derived = deriveExternalClients({ [kimi.id]: kimi });
    expect(derived[0]).toMatchObject({ id: "acp:macbook:kimi-code", label: "Kimi Code", acpArgs: ["acp"] });
    expect(renderToStaticMarkup(<ExternalClientsList clients={derived} roles={{ [kimi.id]: kimi }} envs={[macbook]} />)).toContain("Kimi Code @ Macbook");
    expect(parseAcpArgsInput('acp --profile "my profile" --fast')).toEqual(["acp", "--profile", "my profile", "--fast"]);
  });
});

describe("settings assistant page authority", () => {
  it("revokes a page scope on close and gives reopening a different generation", () => {
    const cur = { active: true, module: "workers" as const, generation: 20 };
    expect(advanceSettingsAssistantPageScope(cur, true, "workers")).toBe(cur);
    const closed = advanceSettingsAssistantPageScope(cur, false, "workers");
    expect(closed).toEqual({ active: false, module: "workers", generation: 21 });
    const reopened = advanceSettingsAssistantPageScope(closed, true, "workers");
    expect(reopened).toEqual({ active: true, module: "workers", generation: 22 });
    expect(advanceSettingsAssistantPageScope(reopened, true, "models")).toEqual({ active: true, module: "models", generation: 23 });
  });
});
