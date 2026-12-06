import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultRolePresets, type KuloSettingsView } from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { WorkbenchShell } from "../shell/workbench-shell";
import { AppearanceModule } from "./appearance-module";
import { ConcurrencyModule } from "./concurrency-module";
import { ExternalClientsModule } from "./external-agents-list";
import { IdentityModule } from "./identity-module";
import { SettingsSection } from "./settings-layout";
import { WorkersModule } from "./workers-module";

const settings = makeSettings({ blocks: { roles: { revision: 1, value: defaultRolePresets() } } });
const update = () => {};

describe("settings controls and layout accessibility", () => {
  it("renders compact appearance selectors, named settings sections, and operable role switches", () => {
    const appearance = renderToStaticMarkup(<AppearanceModule />);
    expect(appearance.match(/aria-haspopup="listbox"/g)).toHaveLength(3);
    expect(appearance.match(/class="[^"]*\bkulo-settings-row\b/g)).toHaveLength(8);
    for (const label of ["跟随系统", "中 · 14 px", "中文", "自动切换形象", "系统通知"]) expect(appearance).toContain(label);
    expect(appearance).not.toContain('type="radio"');
    expect(appearance).not.toContain('type="range"');

    const sections = renderToStaticMarkup(
      <><SettingsSection title="模型连接"><span>a</span></SettingsSection><SettingsSection title="运行策略"><span>b</span></SettingsSection></>,
    );
    const ids = [...sections.matchAll(/<section\b[^>]*aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(sections).toContain(`<h2 id="${id}"`);

    const withExternal: KuloSettingsView = {
      ...settings,
      externalClients: { "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 123, models: [], updatedAt: 123 } },
      blocks: {
        ...settings.blocks,
        roles: {
          revision: 2,
          value: {
            ...settings.blocks.roles.value,
            "external-codex": { id: "external-codex", label: "本机 Codex", whenToUse: "代码", prompt: "外部", enabled: true, externalClientId: "codex:local", external: { kind: "codex", envId: "local", verifiedAt: 123 } },
          },
        },
      },
    };
    const workersHtml = renderToStaticMarkup(<WorkersModule settings={withExternal} onSettingsUpdated={update} />);
    expect(workersHtml.match(/aria-label="启用/g)).toHaveLength(Object.keys(settings.blocks.roles.value).length + 1);
    expect(workersHtml).toContain("Codex @ local");
    expect(renderToStaticMarkup(<ExternalClientsModule settings={withExternal} onSettingsUpdated={update} />)).toContain("连接客户端");
  });

  it("renders runtime switches, numeric inputs, selectors, defaults, and identity/workbench shell semantics", () => {
    const concurrency = renderToStaticMarkup(<ConcurrencyModule settings={settings} onSettingsUpdated={update} />);
    expect(concurrency.match(/<input\b[^>]*inputMode="numeric"[^>]*>/gi)).toHaveLength(4);
    expect(concurrency.match(/<button\b/g)).toHaveLength(4);
    for (const label of ["接收新任务", "执行权限", "执行权限说明", "超时检查说明", "已完成任务显示时长"]) expect(concurrency).toContain(label);
    expect(concurrency).not.toContain('aria-invalid="true"');

    const identity = renderToStaticMarkup(<IdentityModule settings={settings} onSettingsUpdated={update} />);
    expect(identity).toContain("启用长期记忆");
    expect(identity.match(/data-inert="true"/g)).toHaveLength(3);

    for (const [enabled, days, expectedCount] of [[undefined, undefined, 4], [true, 14, 4], [false, 30, 3]] as const) {
      const next = makeSettings({ blocks: { executor: { value: { ...settings.blocks.executor.value, autoArchiveEnabled: enabled, autoArchiveDays: days } } } });
      const html = renderToStaticMarkup(<ConcurrencyModule settings={next} onSettingsUpdated={update} />);
      expect(html.match(/<input\b[^>]*inputMode="numeric"[^>]*>/gi)).toHaveLength(expectedCount);
    }

    for (const [hours, mode, expectedHours, expectedMode] of [[undefined, undefined, "3 小时", "隔离沙箱"], [6, "trusted", "6 小时", "本机信任"], [null, "sandboxed", "一直显示", "隔离沙箱"]] as const) {
      const next = makeSettings({ blocks: { executor: { value: { ...settings.blocks.executor.value, completedTaskDisplayHours: hours, ...(mode ? { executionTrustMode: mode } : {}) } } } });
      const triggers = [...renderToStaticMarkup(<ConcurrencyModule settings={next} onSettingsUpdated={update} />).matchAll(/<button\b[^>]*aria-haspopup="listbox"[^>]*>([\s\S]*?)<\/button>/g)];
      expect(triggers[0]?.[1]).toContain(expectedMode);
      expect(triggers[1]?.[1]).toContain(expectedHours);
    }

    const shellProps = {
      sizeClass: "expanded" as const, leftCollapsed: false, rightCollapsed: false, sheet: undefined, onCloseSheet: update,
      leftLabel: "导航", rightLabel: "辅助", leftControl: <span />, titlebarContent: <h1>设置</h1>, rightControl: <span />,
      leftContent: <span />, centerContent: <span>main</span>, rightContent: <span>aux</span>,
    };
    const prefs = renderToStaticMarkup(<WorkbenchShell {...shellProps} settingsMode />);
    expect(prefs).toContain("kulo-workbench-settings-rail");
    expect(prefs).toContain('data-layout="settings"');
    const collapsed = renderToStaticMarkup(<WorkbenchShell {...shellProps} settingsMode rightCollapsed />);
    expect(collapsed.match(/<aside\b[^>]*class="kulo-workbench-rail kulo-workbench-settings-rail"[^>]*>/)?.[0]).toContain('data-collapsed="true"');
    expect(renderToStaticMarkup(<WorkbenchShell {...shellProps} settingsMode sizeClass="compact" />)).not.toContain("aux");
  });
});
