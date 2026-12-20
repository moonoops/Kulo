import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import type { ProjectView } from "@kulo/protocol";
import { makeSettings, makeCapability, makeTopic, noop } from "../../../test/helpers/fixtures";
import { ModelsModule } from "./models-module";
import { CapabilitiesModule } from "./capabilities-module";
import { ArchivedConversationsModule } from "./archived-conversations-module";
import { SETTINGS_MODULES } from "./settings-helpers";
import { SettingsNavigation } from "./settings-navigation";
import { findSettingsPages, modulePage, pageTitle, SETTINGS_GROUPS, SETTINGS_PAGES, settingsLink, type SettingsPage } from "./settings-pages";
import { ProjectAccess } from "./project-access";

describe("settings entry points", () => {
  it("leaves only four groups in settings and hides advanced configuration by default", () => {
    const html = renderToStaticMarkup(<SettingsNavigation page="appearance" onSelect={() => {}} />);
    expect(SETTINGS_GROUPS.map((g) => g.zh)).toEqual(["我的助理", "连接", "隐私与授权", "高级"]);
    for (const label of ["我的助理", "连接", "隐私与授权", "高级", "我的记忆", "新话题默认 AI", "搜索设置"]) expect(html).toContain(label);
    for (const label of ["Hindsight", "定时任务", "已归档会话", "API、订阅与额度", "角色与并发", "外部记忆服务"]) expect(html).not.toContain(label);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(findSettingsPages()).not.toContain("schedules");
    expect(findSettingsPages()).not.toContain("archives");
    expect(SETTINGS_PAGES.background[0]).toBe("privacy");
    expect(SETTINGS_PAGES.history[0]).toBe("privacy");
    expect(SETTINGS_PAGES.skills[0]).toBe("advanced");
  });

  it("routes the original ten section IDs and titles to the right destination", () => {
    const expected: Record<string, SettingsPage> = {
      appearance: "appearance", workers: "apps", models: "apps", identity: "memory",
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
    expect(findSettingsPages("智能体")[0]).toBe("apps");
    expect(findSettingsPages("定时任务")).toEqual(["schedules"]);
    expect(findSettingsPages("不存在的设置")).toEqual([]);
    for (const key of ["toString", "__proto__", "../permissions", "schedules?cancel=1"]) {
      expect(settingsLink(new URL("https://kulo.invalid/#settings/" + key))).toBeUndefined();
    }
    expect(modulePage("identity", "configure-memory")).toBe("service");
    expect(modulePage("identity", "edit-identity")).toBe("profile");
    expect(modulePage("models", "add-api")).toBe("api");
    expect(modulePage("models", "add-oauth")).toBe("api");
    expect(pageTitle("apps", "en")).toBe("AI apps");
  });

  it("keeps the default AI and quick switches separate from provider settings and credentials", () => {
    const render = (section: "defaultAI" | "api" | "background") => renderToStaticMarkup(
      <ModelsModule section={section} settings={makeSettings()} onSettingsUpdated={noop} />,
    );
    const main = render("defaultAI");
    expect(main).toContain("新话题默认 AI");
    expect(main).not.toContain("API 接入");
    expect(main).not.toContain("后台用量保护");
    const api = render("api");
    expect(api).toContain("后台用量保护");
    expect(api).not.toContain("后台处理模型说明");
    const privacy = render("background");
    expect(privacy).toContain("后台处理模型");
    expect(privacy).not.toContain("模型连接");
    const tools = (section: "capabilities" | "toolOptions") => renderToStaticMarkup(
      <CapabilitiesModule connected section={section} onOpenAdvanced={noop}
        snapshot={{ capabilities: [makeCapability()], revision: 1, jobs: [], inputs: [], skills: [], skillRevision: 1, connections: [] }}
        error={null} loading={false} envs={[]} onRequest={noop} onRefresh={noop} />,
    );
    const ordinary = tools("capabilities");
    expect(ordinary).toContain('role="switch"');
    expect(ordinary).toContain("产品图片");
    expect(ordinary).toContain("工具参数");
    expect(ordinary).not.toContain("GIF");
    expect(tools("toolOptions")).toContain("GIF");
  });

  it("keeps view, restore and guarded delete available without horizontal scrolling on the home archive", () => {
    const html = renderToStaticMarkup(<ArchivedConversationsModule loaded connected topics={[makeTopic({ id: "old", title: "工作日简报", archived: true })]}
      projects={[]} onOpen={noop} onDelete={async () => {}} onRestored={noop} />);
    for (const action of ["查看", "还原", "删除"]) expect(html).toContain(action + "“工作日简报”");
    expect(html).not.toContain("kulo-settings-table-scroll");
  });

  it("only displays manageable project scopes and hides disconnected or restricted data", () => {
    const project = { id: "work", name: "简报项目", workspaceDir: "/test/project", availability: "offline", deviceName: "电脑" } as ProjectView;
    const projects: ProjectView[] = [project, { ...project, name: "已删除", deletedAt: 1 }, { ...project, name: "仅本机", dataPolicy: "device_only" }];
    const render = (connected: boolean) => renderToStaticMarkup(<ProjectAccess connected={connected} loaded projects={projects} onOpen={() => {}} />);
    const available = render(true);
    expect(available).toContain("简报项目");
    expect(available).toContain("管理项目");
    expect(available).toContain("离线");
    expect(available).not.toContain("已删除");
    expect(available).not.toContain("仅本机");
    expect(render(false)).not.toContain("/test/project");
  });
});
