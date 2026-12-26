import { renderToStaticMarkup } from "react-dom/server";
import type { ExternalClientQuotaItem, ExternalClientQuotasView } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { makeSettings } from "../../../test/helpers/fixtures";
import { ExternalAgentQuotaPopover, QuotaPanel } from "./external-agent-quota-popover";
import type { QuotaState } from "./use-external-agent-quotas";

const now = new Date(2026, 3, 3, 17, 15).getTime();
const codex: ExternalClientQuotaItem = {
  clientId: "codex:local", kind: "codex", label: "Codex", envId: "local", envName: "MacBook Pro", deviceOnline: true,
  canRefresh: true, status: "ok", source: "live", fetchedAt: now, stale: false, planLabel: "Plus", windows: [
    { id: "primary", label: "5h", usedPercent: 28, resetsAt: now + 3_600_000, severity: "normal" },
    { id: "secondary", label: "7d", usedPercent: 86, resetsAt: now + 86_400_000, severity: "warning" },
  ],
};
const view = (items: ExternalClientQuotaItem[]): ExternalClientQuotasView => ({ serverTime: now, softTtlMs: 120_000, minRefreshCooldownMs: 15_000, items });
function render(items: ExternalClientQuotaItem[], props: Partial<QuotaState> = {}) {
  return renderToStaticMarkup(<QuotaPanel view={view(items)} clockOffsetMs={Date.now() - now} busy={false} {...props}
    showDevice={items.length > 1} refresh={vi.fn()} />);
}

describe("ExternalAgentQuotaPopover", () => {
  it("supports legacy role bindings and hides the trigger without connected clients", () => {
    expect(renderToStaticMarkup(<ExternalAgentQuotaPopover settings={makeSettings()} envs={[]} />)).toBe("");
    const settings = makeSettings({ blocks: { roles: { value: { codex: {
      id: "codex", label: "Codex", whenToUse: "coding", prompt: "code", external: { kind: "codex", envId: "local" },
    } } } } });
    expect(renderToStaticMarkup(<ExternalAgentQuotaPopover settings={settings} envs={[]} />)).toContain('aria-label="剩余额度"');
  });

  it("shows remaining percentages, accessible values and fill widths in the same direction", () => {
    const html = render([codex]);
    for (const s of ["剩余额度", "刷新额度", "刚刚更新", "Codex", "Plus", "5 小时", "18:15 重置", "7 天", "明天 17:15 重置", "meter--warning"]) {
      expect(html).toContain(s);
    }
    expect(html.match(/role="meter"/g)).toHaveLength(2);
    expect(html).toContain('aria-valuetext="72%, 18:15 重置"');
    const widths = Array.from(html.matchAll(/width:([\d.]+)%/g), match => Number(match[1]));
    for (const [index, remaining] of [72, 14].entries()) {
      expect(html).toContain(`aria-valuenow="${remaining}"`);
      expect(widths[index]).toBeCloseTo(remaining);
      expect(html).toContain(`>${remaining}%<`);
    }
    expect(html).not.toMatch(/已用|28%|86%|使用统计|tokens|30 天|MacBook Pro|tablist/);
  });

  it("keeps 0%, 4% and 100% distinct even when usage is restricted, and labels actual credits separately", () => {
    const html = render([{ ...codex, windows: [{ id: "full", label: "5h", usedPercent: 0 }],
      credits: { hasCredits: true, balanceText: "$58134.11" } }, { ...codex, clientId: "claude-code:remote", kind: "claude-code",
      label: "Claude Code", planLabel: "Max", envName: "Mac mini", ordinaryUsageAllowed: false, windows: [
        { id: "opus", label: "Opus 7d", usedPercent: 96, severity: "exhausted" },
        { id: "empty", label: "5h", usedPercent: 100, severity: "exhausted", resetsAt: now - 1 },
      ], credits: { hasCredits: true, isExtraUsage: true, balanceText: "$3.60 / $20.00", usedPercent: 18 },
    }]);
    for (const s of ["MacBook Pro", "Mac mini", "常规额度受限", "Opus 7 天", "meter--danger", "重置待确认", "Credits 余额 $58,134.11",
      "额外额度剩余 82%", 'aria-valuenow="100"', 'aria-valuenow="4"', 'aria-valuenow="0"']) expect(html).toContain(s);
    expect(html).not.toContain("余额 $3.60");
  });

  it("does not infer a zero balance for missing, blocked or unsupported quota data", () => {
    const noQuota = { ...codex, windows: [], error: "raw diagnostic" };
    for (const [status, label] of [
      ["unsupported", "暂不支持查询额度"], ["device_offline", "设备离线"], ["env_outdated", "需更新设备端"],
      ["api_key_billing", "API 按量计费"], ["unauthenticated", "未登录"], ["unavailable", "暂时无法获取额度"], ["ok", "未提供额度数据"],
    ] as const) {
      const html = render([{ ...noQuota, status }]);
      expect(html).toContain(label);
      expect(html).not.toMatch(/role="meter"|0%|---|raw diagnostic/);
    }
    expect(render([{ ...noQuota, planLabel: "Team" }])).toContain("额度由团队管理");
    expect(render([{ ...noQuota, credits: { unlimited: true, hasCredits: true } }])).toContain("Credits 不限额");
    expect(render([{ ...noQuota, credits: { hasCredits: true, isExtraUsage: true, balanceText: "$5.00" } }])).toContain("额外消费 $5.00");
    expect(render([])).toContain("暂无额度数据");
    const mixed = render([{ ...noQuota, clientId: "acp:local", label: "Other", status: "unsupported", canRefresh: false }, codex]);
    expect(mixed.indexOf("Codex")).toBeLessThan(mixed.indexOf("Other"));
  });

  it("distinguishes initial probes, cached refresh failures and permission loss", () => {
    const loading = render([{ ...codex, status: "unavailable", stale: true, windows: [] }], { busy: true });
    expect(loading).toContain("正在查询额度");
    expect(loading).not.toContain("暂时无法获取额度");
    expect(render([], { view: undefined, busy: true })).toContain('aria-busy="true"');
    const stale = render([{ ...codex, refreshError: "raw diagnostic", fetchedAt: now - 120_000 }]);
    expect(stale).toContain("2 分钟前更新");
    expect(stale).toContain("更新失败，显示上次结果");
    expect(stale).toContain("72%");
    expect(stale).not.toContain("raw diagnostic");
    const denied = render([], { view: undefined, error: "permission" });
    expect(denied).toContain("无权查看额度");
    expect(denied).toContain('aria-label="重试"');
    expect(denied).not.toContain("暂无额度数据");
  });
});
