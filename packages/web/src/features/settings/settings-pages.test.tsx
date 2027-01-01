import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import { makeSettings, makeCapability, makeTopic, noop } from "../../../test/helpers/fixtures";
import { AgentsModule } from "./agents-module";
import { ModelsModule } from "./models-module";
import { CapabilitiesModule } from "./capabilities-module";
import { ArchivedConversationsModule } from "./archived-conversations-module";
import { SETTINGS_MODULES } from "./settings-helpers";
import { SettingsNavigation } from "./settings-navigation";
import { findSettingsPages, modulePage, pageTitle, SETTINGS_GROUPS, SETTINGS_PAGES, settingsLink, settingsPageDirection, type SettingsPage } from "./settings-pages";

describe("settings entry points", () => {
  it("renders all 8 settings entries expanded under 3 non-collapsible groups", () => {
    const html = renderToStaticMarkup(<SettingsNavigation page="appearance" onSelect={() => {}} />);
    expect(SETTINGS_GROUPS.map((g) => g.zh)).toEqual(["常规", "AI 与能力", "连接与系统"]);
    for (const label of [
      "常规", "AI 与能力", "连接与系统",
      "通用", "数据与记忆", "模型 &amp; 订阅", "Agents 管理", "工具技能", "连接与凭据", "设备互联", "系统权限",
      "搜索设置",
    ]) expect(html).toContain(label);
    for (const label of ["用户全局偏好", "用户偏好", "用户记忆", "定时任务", "已归档会话", "历史范围与清空", "项目范围", "已连接工具", "工具参数"]) {
      expect(html).not.toContain(label);
    }
    expect(html).not.toContain("aria-expanded");
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(findSettingsPages()).toHaveLength(8);
    expect(html).not.toContain("第三方 Personal Agent");
    for (const word of ["服务与凭据", "连接器", "飞书", "Telegram"]) expect(findSettingsPages(word)).toContain("connections");
    for (const word of ["其他信息", "参考信息"]) expect(findSettingsPages(word)).toEqual([]);
    expect(settingsLink(new URL("https://kulo.invalid/?settings=connections&tab=information"))).toBe("connections");
    for (const path of ["#/settings/connections/information", "#settings:connections?tab=information", "#/settings/information"]) {
      expect(settingsLink(new URL("https://kulo.invalid/" + path))).toBeUndefined();
    }
    for (const term of ["用户全局偏好", "全局偏好", "Global user preferences", "用户偏好", "个人偏好", "用户记忆", "user.md", "User preferences", "User memory"]) {
      expect(findSettingsPages(term)).toEqual(["memory"]);
    }
    expect(findSettingsPages("SOUL.md")).toEqual(["roles"]);
    expect(findSettingsPages("助理身份")).toEqual(["roles"]);
    expect(settingsLink(new URL("https://kulo.invalid/#settings/assistantProfile"))).toBe("roles");
    expect(findSettingsPages("执行权限")).toEqual(["permissions"]);
    expect(findSettingsPages("沙箱")).toEqual(["permissions"]);
    expect(findSettingsPages("自动归档")).toEqual(["memory"]);
    expect(findSettingsPages("已完成任务显示时长")).toEqual(["appearance"]);
    for (const term of ["免打扰时段", "免打扰强度", "绝不打扰", "Quiet Hours", "Do Not Disturb"]) expect(findSettingsPages(term)).toEqual(["appearance"]);
    expect(findSettingsPages("高级网络选项")).toEqual(["roles"]);
    expect(findSettingsPages("运行设置")).toEqual([]);
    expect(findSettingsPages("Personal Bots")).toEqual(["roles"]);
    expect(findSettingsPages()).not.toContain("schedules");
    expect(findSettingsPages()).not.toContain("archives");
    expect(SETTINGS_PAGES.models[0]).toBe("ai");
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
      ["defaultAI", "models"], ["apps", "models"], ["api", "models"], ["background", "roles"], ["orchestrator", "roles"],
      ["personalBots", "roles"], ["profile", "memory"], ["history", "memory"], ["service", "memory"], ["toolOptions", "capabilities"], ["skills", "capabilities"],
    ] as const) {
      expect(settingsLink(new URL("https://kulo.invalid/#settings/" + legacy))).toBe(target);
    }
    expect(findSettingsPages("智能体")[0]).toBe("roles");
    expect(findSettingsPages("定时任务")).toEqual(["schedules"]);
    expect(findSettingsPages("不存在的设置")).toEqual([]);
    for (const key of ["projects", "toString", "__proto__", "../permissions", "schedules?cancel=1"]) {
      expect(settingsLink(new URL("https://kulo.invalid/#settings/" + key))).toBeUndefined();
    }
    expect(modulePage("identity", "configure-memory")).toBe("memory");
    expect(modulePage("identity", "edit-soul")).toBe("roles");
    expect(modulePage("models", "add-api")).toBe("models");
    expect(modulePage("models", "add-oauth")).toBe("models");
    expect(pageTitle("models", "en")).toBe("Models & subscriptions");
    expect(pageTitle("roles", "en")).toBe("Manage Agents");
    expect(settingsPageDirection("appearance", "machines")).toBe("page-down");
    expect(settingsPageDirection("machines", "appearance")).toBe("page-up");
    expect(settingsPageDirection("models", "roles")).toBe("page-down");
    expect(settingsPageDirection("permissions", "memory")).toBe("page-up");
  });

  it("renders models sections top-to-bottom without tabs or background usage caps, and keeps tools unified", () => {
    const modelsHtml = renderToStaticMarkup(
      <ModelsModule settings={makeSettings()} onSettingsUpdated={noop} />,
    );
    const orderedHeadings = ["API &amp; 订阅", "第三方 Agent"];
    expect(modelsHtml).not.toContain("后台模型");
    expect(findSettingsPages("云端分拣")).toEqual([]);
    for (const query of ["潜意识模型", "Subconscious model", "后台模型", "调度员", "Orchestrator", "Evolver"]) expect(findSettingsPages(query)).toEqual(["roles"]);
    for (const query of ["Pi AI", "agy", "Antigravity"]) expect(findSettingsPages(query)).toEqual(["models"]);
    expect(modelsHtml).not.toContain("默认模型");
    const positions = orderedHeadings.map((h) => modelsHtml.indexOf(h));
    expect(positions.every((pos) => pos >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(modelsHtml).toContain("API 接入");
    expect(modelsHtml).toContain("连接客户端");
    expect(modelsHtml).not.toContain("后台与额度");
    expect(modelsHtml).not.toContain("后台用量保护");
    expect(modelsHtml).not.toContain("新话题默认 AI");
    expect(modelsHtml).not.toContain("模型与订阅视图");

    const rolesHtml = renderToStaticMarkup(<AgentsModule settings={makeSettings()} />);
    for (const label of ["角色预设", "运行设置", "运行状态", "运行策略", "助理身份", "并发智能体上限", "超时检查"]) {
      expect(rolesHtml).not.toContain(label);
    }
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
