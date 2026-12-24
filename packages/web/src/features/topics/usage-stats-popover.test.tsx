import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { EnvNodeDescriptor, ExternalClientQuotasView } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { makeSettings } from "../../../test/helpers/fixtures";
import { ExternalQuotasPanel, ExternalQuotasSyncStatus, UsageBreakdown, UsageStatsPopover } from "./usage-stats-popover";

const { forceOpenPopover } = vi.hoisted(() => ({ forceOpenPopover: { current: false } }));

vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  const Popover = Object.assign(
    (props: ComponentProps<typeof actual.Popover>) => <div data-mock-popover>{props.children}</div>, { ...actual.Popover,
      Content: ({ children, className }: { children?: ReactNode; className?: string }) =>
        forceOpenPopover.current ? <div data-mock-popover-content className={className}>{children}</div> : null,
      Dialog: ({ children, className,
        "aria-label": ariaLabel }: { children?: ReactNode; className?: string; "aria-label"?: string }) =>
        <div role="dialog" aria-label={ariaLabel} className={className}>{children}</div>,
      Heading: ({ children, className }: { children?: ReactNode; className?: string }) => <h2 className={className}>{children}</h2>,
    },);
  return { ...actual, Popover };
});

const localEnv: EnvNodeDescriptor = {
  id: "local", name: "MacBook Pro", kind: "local", online: true, platform: "darwin", arch: "arm64",
  rootDir: "/tmp", capabilities: ["external-agents", "external-agent-quota"], connectedAt: 1, lastSeenAt: 1,
};

describe("UsageStatsPopover", () => {
  it("shows both connection names for an identical model, separates background work and excludes unreported calls from bars", () => {
    const html = renderToStaticMarkup(<UsageBreakdown data={{
      range: "today", totalTokens: 1000, turns: 5, backgroundTurns: 2, unreportedTurns: 2,
      models: [
        { provider: "oauth-a", connectionName: "工作账号", source: "conversation", model: "luna", totalTokens: 990, turns: 2 },
        { provider: "oauth-b", connectionName: "个人账号", source: "background", model: "luna", totalTokens: 10, turns: 2, unreportedTurns: 1 },
        { provider: "acp:pi", connectionName: "Pi · Mac mini", source: "conversation", model: "luna", totalTokens: 0, turns: 1, unreportedTurns: 1 },
      ],
    }} />);
    for (const s of ["工作账号 · 对话 · luna", "个人账号 · 后台 · luna", "Pi · Mac mini", "1 次未上报", "3 轮", "后台 2 次", "已上报"]) {
      expect(html).toContain(s);
    }
    expect(html.match(/role="progressbar"/g)).toHaveLength(2);
    expect(html).toContain('aria-valuenow="1"');
    expect(html).not.toContain("oauth-a");
    expect(html).not.toContain("oauth-b");
  });

  it("distinguishes zero activity from unreported usage and supports old Hub responses", () => {
    const noReports = renderToStaticMarkup(<UsageBreakdown data={{
      range: "7", totalTokens: 0, turns: 1, models: [{ provider: "acp:codex", model: "luna", totalTokens: 0, turns: 1 }],
    }} />);
    expect(noReports).toContain("未上报");
    expect(noReports).not.toContain("tokens");
    expect(noReports).not.toContain('role="progressbar"');
    const empty = renderToStaticMarkup(<UsageBreakdown data={{ range: "30", totalTokens: 0, turns: 0, models: [] }} />);
    expect(empty).toContain("0 轮");
    expect(empty).toContain("tokens");
    expect(empty).not.toContain("未上报");
  });

  it("switches between single-view usage and tabbed external-agent views based on connected clients", () => {
    forceOpenPopover.current = true;
    const single = renderToStaticMarkup(<UsageStatsPopover settings={makeSettings()} envs={[localEnv]} messagesCount={0} />);
    expect(single).toContain('aria-label="使用统计"');
    expect(single).not.toContain("外部 Agent");
    for (const label of ["今天", "7 天", "30 天"]) expect(single).toContain(label);

    const withClient = makeSettings({
      externalClients: { "codex:local": { id: "codex:local", kind: "codex", envId: "local", models: [], updatedAt: 1 } },
    });
    const tabbed = renderToStaticMarkup(<UsageStatsPopover settings={withClient} envs={[localEnv]} messagesCount={0} />);
    expect(tabbed).toContain('role="dialog"');
    expect(tabbed).toContain("用量");
    expect(tabbed).toContain("外部 Agent");

    const legacy = renderToStaticMarkup(<UsageStatsPopover settings={makeSettings({
          blocks: { roles: { value: { codex: { id: "codex", label: "Codex", whenToUse: "coding", prompt: "code",
            external: { kind: "codex", envId: "local" } } } } }, })}
        envs={[localEnv]}
        messagesCount={0}
      />,
    );
    expect(legacy).toContain("外部 Agent");

    forceOpenPopover.current = false;
    const closed = renderToStaticMarkup(<UsageStatsPopover settings={withClient} envs={[localEnv]} messagesCount={0} />);
    expect(closed.match(/aria-label="使用统计"/g)).toHaveLength(1);
  });

  it("renders flat ordered quota rows, severity indicators, credits, sync status, and error retry",
    () => {
    const now = 1_760_000_000_000;
    const view: ExternalClientQuotasView = {
      serverTime: now,
      softTtlMs: 120_000,
      minRefreshCooldownMs: 15_000,
      items: [
        { clientId: "antigravity:local", kind: "antigravity", label: "Antigravity", envId: "local",
          envName: "MacBook Pro", deviceOnline: true, canRefresh: false, status: "unsupported", stale: false, windows: [] },
        {
          clientId: "codex:local", kind: "codex", label: "Codex", envId: "local", envName: "MacBook Pro",
          deviceOnline: true, canRefresh: true, status: "ok", source: "live", fetchedAt: now - 60_000, stale: false, planLabel: "Plus",
          windows: [
            { id: "codex:primary", label: "5h", usedPercent: 0, windowMinutes: 300, resetsAt: now + 3_600_000, severity: "normal" },
            { id: "codex:secondary", label: "7d", usedPercent: 86, windowMinutes: 10080,
              resetsAt: now + 86_400_000 * 3,
              severity: "warning" },
          ],
          credits: { hasCredits: true, balanceText: "$58134.11" },
        },
        {
          clientId: "claude-code:local", kind: "claude-code", label: "Claude Code", envId: "local", envName: "MacBook Pro",
          deviceOnline: true, canRefresh: true, status: "ok", source: "live", fetchedAt: now - 30_000, stale: false, planLabel: "Max",
          windows: [{ id: "claude:seven_day", label: "7d", usedPercent: 96, windowMinutes: 10080,
            resetsAt: now + 86_400_000 * 2, severity: "exhausted" }],
          credits: { hasCredits: true, isExtraUsage: true, balanceText: "$3.60 / $20.00", usedPercent: 18 },
        },
        { clientId: "grok:remote", kind: "grok", label: "Grok Build", envId: "remote",
          envName: "Mac mini",
          deviceOnline: false, canRefresh: false, status: "device_offline", stale: false, windows: [] },
      ],
    };

    const single = renderToStaticMarkup(
      <ExternalQuotasPanel quotaView={view} clockOffsetMs={0} loading={false} refreshing={false} error={null} showDeviceName={false} onRefresh={vi.fn()} />,
    );
    for (const token of ["Codex", "Plus", "已用 0%", "已用 86%", "text-warning", "已用 96%",
      "text-danger",
      "progress-bar--warning", "progress-bar--danger", "Credits 余额 $58,134.11", "超额已用 $3.60 / $20.00（18%）", "Antigravity", "设备离线", "--- / ---"]) {
      expect(single).toContain(token);
    }
    expect(single).not.toContain("<button");
    expect(single.match(/role="progressbar"/g)).toHaveLength(3);
    expect(single.indexOf("Codex")).toBeLessThan(single.indexOf("Antigravity"));
    expect(single.indexOf("Antigravity")).toBeLessThan(single.indexOf("Grok Build"));
    expect(single).not.toContain("MacBook Pro");

    const multi = renderToStaticMarkup(
      <ExternalQuotasPanel quotaView={view} clockOffsetMs={0} loading={false} refreshing={true} error={null} showDeviceName={true} onRefresh={vi.fn()} />,
    );
    expect(multi).toContain("MacBook Pro");
    expect(multi).toContain("Mac mini");
    expect(multi).toContain('aria-busy="true"');

    expect(renderToStaticMarkup(<ExternalQuotasSyncStatus quotaView={view} clockOffsetMs={Date.now() - now} loading={false} refreshing={false} />)).toContain("刚刚更新");
    expect(renderToStaticMarkup(<ExternalQuotasSyncStatus quotaView={{ ...view, items: [view.items[1]!] }} clockOffsetMs={Date.now() - now} loading={false} refreshing={false} />)).toContain("1 分钟前");
    const refreshingSync = renderToStaticMarkup(<ExternalQuotasSyncStatus quotaView={view} clockOffsetMs={0} loading={false} refreshing={true} />);
    expect(refreshingSync).toContain("更新中…");
    expect(refreshingSync).toContain("motion-reduce:animate-none");
    expect(renderToStaticMarkup(<ExternalQuotasSyncStatus quotaView={{ ...view, items: [view.items[0]!] }} clockOffsetMs={0} loading={false} refreshing={false} />)).toBe("");

    const errHtml = renderToStaticMarkup(
      <ExternalQuotasPanel quotaView={null} clockOffsetMs={0} loading={false} refreshing={false} error="network error" showDeviceName={false} onRefresh={vi.fn()} />,
    );
    expect(errHtml).toContain("network error");
    expect(errHtml).toContain("重试");
  });
});
