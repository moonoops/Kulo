import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ExternalClientConnection, TicketCardView, TicketRecord } from "@kulo/protocol";
import { makeProvider, makeProviderModel, makeTicket } from "../../../test/helpers/fixtures";
import { KuloTaskProjection, TaskStatus } from "../../kulo-tasks";
import { buildSameEngineResumeOptions, QuotaResumePopover, TaskQuotaActions } from "./quota-resume-popover";
import { isTicketQuotaPaused, isTicketRunHealthStuck, taskNeedsAttention, taskRank, taskStatusLabel, ticketWaitLabel } from "./task-model";
import { KuloTaskRail } from "./task-rail";

const providers = [
  makeProvider({
    id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", supportsOAuth: false,
    models: [
      makeProviderModel({ id: "gpt-4o", name: "GPT-4o", vision: false, modalities: ["text"] }),
      makeProviderModel({ id: "gpt-4o-mini", name: "GPT-4o Mini", reasoning: false, vision: false, modalities: ["text"] }),
      makeProviderModel({ id: "dall-e-3", name: "DALL-E 3", reasoning: false, vision: false, modalities: ["text"] }),
    ],
  }),
  makeProvider({ id: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com/v1", models: [makeProviderModel({ id: "claude-opus-4", name: "Claude Opus 4" })] }),
  makeProvider({ id: "local-ollama", name: "Ollama Local", builtin: false, authenticated: false, baseUrl: "http://127.0.0.1:11434/v1", models: [makeProviderModel({ id: "qwen2.5-coder:32b", name: "Qwen 2.5 Coder 32B" })] }),
  makeProvider({ id: "unconfigured", name: "Unconfigured", authenticated: false, baseUrl: "https://api.example.com/v1", models: [makeProviderModel({ id: "hidden-model", name: "Hidden" })] }),
];

const externalClients: Record<string, ExternalClientConnection> = {
  "codex:local": { id: "codex:local", kind: "codex", envId: "local", label: "Codex", models: [{ id: "gpt-5-codex", name: "GPT-5 Codex" }, { id: "gpt-5-codex-mini", name: "GPT-5 Codex Mini" }], updatedAt: 1 },
  "claude-code:local": { id: "claude-code:local", kind: "claude-code", envId: "local", label: "Claude Code", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }], updatedAt: 1 },
};

const baseCard = makeTicket({
  id: "T-0001", title: "实现额度暂停与恢复", role: "developer", roleLabel: "开发智能体", status: "waiting",
  waiting: { reason: "quota", since: 2, detail: "Monthly usage limit reached" },
  quotaPause: { kind: "provider_quota", provider: "openai", modelId: "gpt-4o", errorMessage: "Monthly usage limit reached", pausedAt: 2 },
});

describe("quota pause & run-health stuck UI", () => {
  it("classifies quota pause as attention-required and filters same-engine/usage_cap/external options", () => {
    expect(ticketWaitLabel({ reason: "quota", since: 1 })).toBe("额度暂停");
    expect(taskStatusLabel(baseCard)).toBe("额度暂停");
    expect(isTicketQuotaPaused(baseCard)).toBe(true);
    expect(taskNeedsAttention(baseCard)).toBe(true);
    expect(taskRank(baseCard)).toBe(0);
    expect(renderToStaticMarkup(<TaskStatus status="waiting" waiting={{ reason: "quota", since: 1 }} />)).toContain("额度暂停");

    const builtIn = buildSameEngineResumeOptions({ ticket: baseCard, providers, externalClients, defaultProvider: "openai", defaultModel: "gpt-4o" });
    expect(builtIn.map((o) => `${o.provider}:${o.modelId}`)).toEqual(["openai:gpt-4o", "openai:gpt-4o-mini", "anthropic:claude-opus-4", "local-ollama:qwen2.5-coder:32b"]);
    expect(builtIn.find((o) => o.modelId === "gpt-4o")).toMatchObject({ exhausted: true, disabled: true });
    expect(builtIn.find((o) => o.modelId === "claude-opus-4")?.disabled).toBe(false);

    const capped = buildSameEngineResumeOptions({ ticket: { ...baseCard, quotaPause: { ...baseCard.quotaPause!, kind: "usage_cap" } }, providers, defaultProvider: "openai", defaultModel: "gpt-4o" });
    expect(capped.find((o) => o.modelId === "claude-opus-4")?.disabled).toBe(true);
    expect(capped.find((o) => o.modelId === "qwen2.5-coder:32b")?.disabled).toBe(false);

    const extOpts = buildSameEngineResumeOptions({
      ticket: { ...baseCard, externalAgentKind: "codex", externalClientId: "codex:local", externalModelId: "gpt-5-codex", quotaPause: { kind: "external_quota", externalClientId: "codex:local", modelId: "gpt-5-codex", errorMessage: "Limit", pausedAt: 2 } },
      providers, externalClients,
    });
    expect(extOpts.map((o) => o.modelId)).toEqual(["gpt-5-codex", "gpt-5-codex-mini"]);
    expect(extOpts[0]).toMatchObject({ exhausted: true, disabled: true });
    expect(extOpts[1]?.disabled).toBe(false);
  });

  it("renders quota and run-health stuck controls on rail, detail, and standalone components", () => {
    const railQuota = renderToStaticMarkup(<KuloTaskRail tickets={[baseCard]} providers={providers} externalClients={externalClients} defaultProvider="openai" defaultModel="gpt-4o" onProject={() => {}} onResumeOverride={async () => {}} onStop={async () => {}} />);
    for (const s of ["额度暂停", 'data-attention="true"', "换模型继续", "重试", "停止"]) expect(railQuota).toContain(s);

    const stuckCard: TicketCardView = { ...baseCard, status: "running", waiting: undefined, quotaPause: undefined, runHealthStuck: { kind: "doom_loop", reason: "连续 5 轮重复", at: 3 } };
    expect(isTicketRunHealthStuck(stuckCard)).toBe(true);
    expect(renderToStaticMarkup(<KuloTaskRail tickets={[stuckCard]} providers={providers} onProject={() => {}} onResumeOverride={async () => {}} />)).toContain("换更强模型继续");

    const stuckRec: TicketRecord = { id: "T-2", commandId: "c2", title: "停滞任务", goal: "g", scope: "s", role: "developer", status: "running", envId: "local", workspaceDir: "/p", workerConversationId: 5, runEpoch: 1, createdAt: 1, updatedAt: 3, runHealthStuck: { kind: "judge_stuck", reason: "模型陷入死循环", at: 3 } };
    const detail = renderToStaticMarkup(<KuloTaskProjection detail={{ ticket: stuckRec, transcript: [], live: { busy: false, activeTools: [], queuedCount: 0 } }} roleLabel="开发智能体" onAnswerBlocker={async () => {}} onStop={() => {}} onRetry={async () => {}} onResumeOverride={async () => {}} providers={providers} onArchiveClose={async () => {}} onDefer={() => {}} />);
    expect(detail).toContain("任务疑似停滞");
    expect(detail).toContain("模型陷入死循环");
    expect(detail).toContain("换更强模型继续");

    expect(renderToStaticMarkup(<QuotaResumePopover ticket={baseCard} mode="quota" providers={providers} onResumeOverride={async () => {}} />)).toContain("换模型继续");
    const actions = renderToStaticMarkup(<TaskQuotaActions ticket={baseCard} providers={providers} onResumeOverride={async () => {}} onStop={async () => {}} />);
    expect(actions).toContain("换模型继续");
    expect(actions).toContain("重试");
    expect(actions).toContain("停止");
  });
});
