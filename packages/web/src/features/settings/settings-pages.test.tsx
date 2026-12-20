import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import { makeSettings, makeCapability, makeTopic, noop } from "../../../test/helpers/fixtures";
import { AgentsModule } from "./agents-module";
import { ModelsModule } from "./models-module";
import { CapabilitiesModule } from "./capabilities-module";
import { ArchivedConversationsModule } from "./archived-conversations-module";
import { SETTINGS_MODULES } from "./settings-helpers";
import { SettingsNavigation } from "./settings-navigation";
import { findSettingsPages, modulePage, pageTitle, SETTINGS_GROUPS, SETTINGS_PAGES, settingsLink, type SettingsPage } from "./settings-pages";

describe("settings entry points", () => {
  it("renders all 10 settings entries expanded under 3 non-collapsible groups", () => {
    const html = renderToStaticMarkup(<SettingsNavigation page="appearance" onSelect={() => {}} />);
    expect(SETTINGS_GROUPS.map((g) => g.zh)).toEqual(["常规", "AI 与能力", "连接与系统"]);
    for (const label of [
      "常规", "AI 与能力", "连接与系统",
      "通用", "助理身份", "记忆", "模型 &amp; 订阅", "个人助理", "角色与运行", "工具技能", "服务与凭据", "设备互联", "系统权限",
      "搜索设置",
    ]) expect(html).toContain(label);
    for (const label of ["定时任务", "已归档会话", "历史范围与清空", "项目范围", "已连接工具", "工具参数"]) {
      expect(html).not.toContain(label);
    }
    expect(html).not.toContain("aria-expanded");
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(findSettingsPages()).toHaveLength(10);
    expect(findSettingsPages()).not.toContain("schedules");
    expect(findSettingsPages()).not.toContain("archives");
    expect(SETTINGS_PAGES.models[0]).toBe("ai");
    expect(SETTINGS_PAGES.personalBots[0]).toBe("ai");
    expect(SETTINGS_PAGES.roles[0]).toBe("ai");
    expect(SETTINGS_PAGES.memory[0]).toBe("general");
  });

  it("routes the original ten section IDs, legacy aliases, and titles to the right destination", () => {
    const expected: Record<string, SettingsPage> = {
      appearance: "appearance", workers: "roles", models: "models", identity: "memory",
      permissions: "permissions", machines: "machines", connections: "connections",
      capabilities: "capabilities", schedules: "schedules", archives: "archives",
    };
    expect(SETTINGS_MODULES).toHaveLength(10);
    for (const { id, title, en } of SETTINGS_MODULES) {
      for (const suffix of ["?settings=" + id, "?settingsModule=" + id, "#/settings/" + id, "#settings:" + id]) {
        expect(settingsLink(new URL("https://kulo.invalid/" + suffix))).toBe(expected[id]);
      }
      expect(findSettingsPages(title)[0]).toBe(expected[id]);
      expect(findSettingsPages(" " + en.toUpperCase() + " ")).toContain(expected[id]);
    }
    for (const [legacy, target] of [
      ["defaultAI", "models"], ["apps", "models"], ["api", "models"], ["background", "models"],
      ["history", "memory"], ["service", "memory"], ["toolOptions", "capabilities"], ["skills", "capabilities"], ["projects", "permissions"],
    ] as const) {
      expect(settingsLink(new URL("https://kulo.invalid/#settings/" + legacy))).toBe(target);
    }
    expect(findSettingsPages("智能体")[0]).toBe("roles");
    expect(findSettingsPages("定时任务")).toEqual(["schedules"]);
    expect(findSettingsPages("不存在的设置")).toEqual([]);
    for (const key of ["toString", "__proto__", "../permissions", "schedules?cancel=1"]) {
      expect(settingsLink(new URL("https://kulo.invalid/#settings/" + key))).toBeUndefined();
    }
    expect(modulePage("identity", "configure-memory")).toBe("memory");
    expect(modulePage("identity", "edit-identity")).toBe("profile");
    expect(modulePage("models", "add-api")).toBe("models");
    expect(modulePage("models", "add-oauth")).toBe("models");
    expect(pageTitle("models", "en")).toBe("Models & subscriptions");
    expect(pageTitle("roles", "en")).toBe("Roles & runtime");
  });

  it("merges default AI with third-party agents, API/subscriptions, and background limits, and keeps tools unified", () => {
    const models = (tab: "external-agents" | "api" | "background") => renderToStaticMarkup(
      <ModelsModule tab={tab} settings={makeSettings()} onSettingsUpdated={noop} />,
    );
    const ext = models("external-agents");
    expect(ext).toContain("新话题默认 AI");
    expect(ext).toContain("第三方 Agent");
    expect(ext).toContain("API 与订阅");
    expect(ext).toContain("后台与额度");
    const api = models("api");
    expect(api).toContain("模型连接");
    expect(api).toContain("API 接入");
    const bg = models("background");
    expect(bg).toContain("后台处理模型");
    expect(bg).toContain("后台用量保护");

    const rolesHtml = renderToStaticMarkup(<AgentsModule settings={makeSettings()} onSettingsUpdated={noop} />);
    expect(rolesHtml).toContain("角色预设");
    expect(rolesHtml).toContain("运行设置");
    expect(rolesHtml).not.toContain("第三方 Agent");

    const tools = renderToStaticMarkup(
      <CapabilitiesModule connected
        snapshot={{ capabilities: [makeCapability()], revision: 1, jobs: [], inputs: [], skills: [], skillRevision: 1, connections: [] }}
        error={null} loading={false} envs={[]} onRequest={noop} onRefresh={noop} />,
    );
    expect(tools).toContain("产品图片");
    expect(tools).toContain("GIF");
    expect(tools).toContain("语音与通话");
    expect(tools).not.toContain("工具参数");
    expect(tools).not.toContain("Google Flow");
  });

  it("keeps view, restore and guarded delete available without horizontal scrolling on the home archive", () => {
    const html = renderToStaticMarkup(<ArchivedConversationsModule loaded connected topics={[makeTopic({ id: "old", title: "工作日简报", archived: true })]}
      projects={[]} onOpen={noop} onDelete={async () => {}} onRestored={noop} />);
    for (const action of ["查看", "还原", "删除"]) expect(html).toContain(action + "“工作日简报”");
    expect(html).not.toContain("kulo-settings-table-scroll");
  });
});
